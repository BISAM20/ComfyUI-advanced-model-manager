"""
File manager backend: browse, create, rename, move and delete files and folders
inside ComfyUI's data directories, on Linux and Windows.

The client never sends a filesystem path. Every item is addressed as
(root id, relative path with "/" separators), where the roots are the folders
returned by get_roots(). Nothing outside those roots can be named.

Symlinks and Windows junctions are followed when browsing (model folders are
often links to another drive), but rename, move and delete act on the link
itself and never on what it points to.
"""
import errno
import hashlib
import os
import shutil
import stat
import threading
import uuid
from pathlib import Path

from .model_manager import (
    CANONICAL_FOLDERS,
    get_downloads,
    get_models_dir,
    get_moves,
    get_workflows_dir,
)

IS_WINDOWS = os.name == "nt"

_CHUNK = 8 * 1024 * 1024
_TREE_LIMIT = 5000

_WINDOWS_BAD_CHARS = set('<>:"|?*')
_WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {
    f"{p}{n}" for p in ("COM", "LPT") for n in range(1, 10)
}

# One lock for every change, so two requests cannot both pass the "destination
# is free" check and then overwrite each other.
_change_lock = threading.RLock()

_jobs: dict = {}
_jobs_lock = threading.Lock()


class FsError(ValueError):
    """A problem the user can act on; the message is shown as is."""


# ── Roots ─────────────────────────────────────────────────────────────────────

def _abs(path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _real(path) -> str:
    return os.path.normcase(os.path.realpath(str(path)))


def _inside(child: str, parent: str) -> bool:
    """True if child is parent or lives under it. Both must be normalised."""
    return child == parent or child.startswith(parent.rstrip(os.sep) + os.sep)


def _folder_paths():
    try:
        import folder_paths
        return folder_paths
    except Exception:
        return None


def _registered_folders() -> list[tuple[str, str]]:
    """(folder type, directory) for every model folder ComfyUI knows about."""
    fp = _folder_paths()
    if fp is None:
        return []
    result = []
    for name, entry in list(fp.folder_names_and_paths.items()):
        if name == "custom_nodes":
            continue
        for p in entry[0]:
            result.append((name, p))
    return result


def get_roots() -> list[dict]:
    """The top-level folders the file manager may work in."""
    fp = _folder_paths()
    candidates = [("models", "Models", get_models_dir())]
    try:
        candidates.append(("workflows", "Workflows", get_workflows_dir()))
    except OSError:
        pass
    if fp is not None:
        candidates.append(("input", "Input", Path(fp.get_input_directory())))
        candidates.append(("output", "Output", Path(fp.get_output_directory())))

    roots = [{"id": i, "label": label, "path": os.path.abspath(str(p))}
             for i, label, p in candidates if os.path.isdir(p)]

    # Model folders on other drives (extra_model_paths.yaml). Code directories
    # and anything that contains the ComfyUI install are never exposed.
    base = _abs(getattr(fp, "base_path", get_models_dir().parent))
    code = [_abs(p) for name, entry in
            (fp.folder_names_and_paths.items() if fp else [])
            if name == "custom_nodes" for p in entry[0]]
    code.append(os.path.join(base, "custom_nodes"))

    extras: dict[str, tuple[str, str]] = {}
    for name, p in _registered_folders():
        key = _abs(p)
        if not os.path.isdir(p) or _inside(base, key):
            continue
        if any(_inside(key, c) for c in code):
            continue
        extras.setdefault(key, (name, os.path.abspath(str(p))))

    taken = [_abs(r["path"]) for r in roots]
    for key in sorted(extras, key=len):
        if any(_inside(key, t) for t in taken):
            continue
        name, path = extras[key]
        taken.append(key)
        roots.append({
            "id":    "extra-" + hashlib.sha1(key.encode("utf-8", "surrogatepass")).hexdigest()[:10],
            "label": f"{name} ({path})",
            "path":  path,
        })
    return roots


def _root(root_id: str) -> dict:
    for r in get_roots():
        if r["id"] == root_id:
            return r
    raise FsError("Unknown root folder. Reload the file manager.")


def resolve(root_id: str, rel: str) -> Path:
    """Turn (root, relative path) into a filesystem path inside that root."""
    base = Path(_root(root_id)["path"])
    if rel in ("", None):
        return base
    if not isinstance(rel, str):
        raise FsError("Invalid path.")
    parts = rel.split("/")
    for part in parts:
        if part in ("", ".", "..") or "\0" in part:
            raise FsError("Invalid path.")
        # A backslash or colon would let Windows read this as more than one name
        if IS_WINDOWS and ("\\" in part or ":" in part):
            raise FsError("Invalid path.")
    return base.joinpath(*parts)


def validate_name(name: str) -> str:
    """Check a new file or folder name typed by the user."""
    name = name if isinstance(name, str) else ""
    if not name or name != name.strip():
        raise FsError("Name cannot be empty or start/end with a space.")
    if name.startswith("."):
        raise FsError("Name cannot start with a dot (it would be hidden).")
    if "/" in name or "\\" in name or any(ord(c) < 32 for c in name):
        raise FsError("Name cannot contain slashes or control characters.")
    if len(name.encode("utf-8", "surrogatepass")) > 240:
        raise FsError("Name is too long.")
    if IS_WINDOWS:
        if _WINDOWS_BAD_CHARS & set(name):
            raise FsError('Windows does not allow < > : " | ? * in names.')
        if name.endswith("."):
            raise FsError("Windows does not allow a name ending with a dot.")
        if name.split(".")[0].rstrip().upper() in _WINDOWS_RESERVED:
            raise FsError(f"'{name}' is a reserved name on Windows.")
    return name


# ── Guards ────────────────────────────────────────────────────────────────────

def _is_link(path) -> bool:
    """Symlink, or Windows junction."""
    if os.path.islink(path):
        return True
    if not IS_WINDOWS:
        return False
    try:
        tag = getattr(os.lstat(path), "st_reparse_tag", 0)
    except OSError:
        return False
    return tag == getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)


def _protected_paths() -> set[str]:
    """Folders ComfyUI depends on: renaming or removing one breaks loading."""
    models = get_models_dir()
    paths = [p for _name, p in _registered_folders()]
    paths += [str(models / name) for name in CANONICAL_FOLDERS]
    paths += [r["path"] for r in get_roots()]
    return {f(p) for p in paths for f in (_abs, _real)}


def _is_protected(path, protected: set[str]) -> bool:
    keys = [_abs(path)]
    if not _is_link(path):
        keys.append(_real(path))
    # Also protected if a protected folder lives somewhere inside it
    return any(_inside(p, k) for k in keys for p in protected)


def _busy_paths() -> list[str]:
    """Files currently being written by a download or a move."""
    busy = []
    for d in get_downloads().values():
        if d.get("status") in ("queued", "downloading"):
            busy += [d["dest"], d["dest"] + ".part"]
    for m in get_moves().values():
        if m.get("status") in ("queued", "moving"):
            busy += [m["src"], m["dest"]]
    with _jobs_lock:
        for j in _jobs.values():
            if j["status"] in ("queued", "moving"):
                for src, dest in j["_plan"]:
                    busy += [src, dest]
    return [_real(p) for p in busy]


def _require_free(path: Path, busy: list[str]):
    key = _real(path)
    if any(_inside(b, key) or _inside(key, b) for b in busy):
        raise FsError(f"'{path.name}' is being downloaded or moved. Try again when it finishes.")


def _require_changeable(path: Path, protected: set[str], busy: list[str]):
    if not os.path.lexists(path):
        raise FsError(f"'{path.name}' no longer exists. Refresh the folder.")
    if _is_protected(path, protected):
        raise FsError(f"'{path.name}' is a folder ComfyUI depends on and cannot be changed.")
    _require_free(path, busy)


# ── Browsing ──────────────────────────────────────────────────────────────────

def list_dir(root_id: str, rel: str = "") -> dict:
    folder = resolve(root_id, rel)
    if not folder.is_dir():
        raise FsError("Folder not found.")
    protected = _protected_paths()
    entries = []
    with os.scandir(folder) as it:
        for e in it:
            if e.name.startswith("."):
                continue
            try:
                is_dir = e.is_dir()
                link = _is_link(e.path)
                try:
                    st = e.stat()
                except OSError:          # broken link
                    st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            entries.append({
                "name": e.name,
                "type": "dir" if is_dir else "file",
                "size": None if is_dir else st.st_size,
                "mtime": st.st_mtime,
                "link": link,
                "protected": is_dir and _is_protected(e.path, protected),
            })
    entries.sort(key=lambda x: (x["type"] != "dir", x["name"].lower()))
    return {"root": root_id, "path": rel, "full_path": str(folder), "entries": entries}


def list_tree() -> list[dict]:
    """Every folder in every root, used to pick a move destination."""
    out: list[dict] = []
    for root in get_roots():
        seen = set()          # real paths, so a link loop cannot recurse forever
        stack = [(root["path"], "")]
        while stack and len(out) < _TREE_LIMIT:
            path, rel = stack.pop()
            real = _real(path)
            if real in seen:
                continue
            seen.add(real)
            out.append({"root": root["id"], "root_label": root["label"], "path": rel})
            try:
                with os.scandir(path) as it:
                    subs = sorted((e for e in it
                                   if not e.name.startswith(".") and e.is_dir()),
                                  key=lambda e: e.name.lower(), reverse=True)
            except OSError:
                continue
            stack.extend((e.path, f"{rel}/{e.name}" if rel else e.name) for e in subs)
    return out


def _measure(path) -> tuple[int, int, int]:
    """(files, folders, bytes) under path, without following links."""
    if _is_link(path) or not os.path.isdir(path):
        try:
            return 1, 0, os.lstat(path).st_size
        except OSError:
            return 1, 0, 0
    files = folders = size = 0
    with os.scandir(path) as it:
        for e in it:
            if e.is_dir(follow_symlinks=False) and not _is_link(e.path):
                f, d, s = _measure(e.path)
                files, folders, size = files + f, folders + d + 1, size + s
            else:
                files += 1
                size += e.stat(follow_symlinks=False).st_size
    return files, folders, size


def summarize(root_id: str, rels: list[str]) -> dict:
    """What a delete of these items would remove."""
    files = folders = size = 0
    for rel in rels:
        path = resolve(root_id, rel)
        f, d, s = _measure(path)
        if os.path.isdir(path) and not _is_link(path):
            d += 1
        files, folders, size = files + f, folders + d, size + s
    return {"files": files, "folders": folders, "size": size}


# ── Changes ───────────────────────────────────────────────────────────────────

def make_dir(root_id: str, rel: str, name: str) -> str:
    name = validate_name(name)
    with _change_lock:
        parent = resolve(root_id, rel)
        if not parent.is_dir():
            raise FsError("Folder not found.")
        target = parent / name
        if os.path.lexists(target):
            raise FsError(f"'{name}' already exists here.")
        target.mkdir()
    return f"{rel}/{name}" if rel else name


def rename(root_id: str, rel: str, name: str) -> str:
    name = validate_name(name)
    if not rel:
        raise FsError("A root folder cannot be renamed.")
    with _change_lock:
        src = resolve(root_id, rel)
        _require_changeable(src, _protected_paths(), _busy_paths())
        dest = src.parent / name
        if name != src.name:
            # On a case-insensitive disk "Lora" -> "lora" finds itself
            case_only = name.lower() == src.name.lower() and os.path.exists(dest) \
                and os.path.samefile(src, dest)
            if os.path.lexists(dest) and not case_only:
                raise FsError(f"'{name}' already exists here.")
            os.rename(src, dest)
    parent = rel.rpartition("/")[0]
    return f"{parent}/{name}" if parent else name


def _clear_readonly(func, path, _exc):
    """Windows refuses to delete read-only files until the flag is cleared."""
    os.chmod(path, stat.S_IWRITE)
    func(path)


def _remove(path):
    if _is_link(path):
        try:
            os.unlink(path)
        except OSError:
            os.rmdir(path)          # junction: removes the link, not the target
    elif os.path.isdir(path):
        shutil.rmtree(path, onerror=_clear_readonly)
    else:
        try:
            os.unlink(path)
        except PermissionError:
            _clear_readonly(os.unlink, path, None)


def delete(root_id: str, rels: list[str], recursive: bool = False) -> int:
    if not rels or not all(isinstance(r, str) and r for r in rels):
        raise FsError("Nothing selected, or a root folder was selected.")
    with _change_lock:
        protected, busy = _protected_paths(), _busy_paths()
        paths = [resolve(root_id, r) for r in rels]
        # Check everything first so a bad item does not leave a half-done delete
        for p in paths:
            _require_changeable(p, protected, busy)
            if not recursive and p.is_dir() and not _is_link(p) and any(p.iterdir()):
                raise FsError(f"Folder '{p.name}' is not empty.")
        for p in paths:
            if os.path.lexists(p):
                _remove(p)
    return len(paths)


# ── Moving ────────────────────────────────────────────────────────────────────

def _public(job: dict) -> dict:
    return {k: v for k, v in job.items() if not k.startswith("_")}


def get_job(job_id: str):
    with _jobs_lock:
        job = _jobs.get(job_id)
        return _public(job) if job else None


def cancel_job(job_id: str) -> bool:
    with _jobs_lock:
        job = _jobs.get(job_id)
        if job and job["status"] in ("queued", "moving"):
            job["_cancel"] = True
            return True
    return False


def plan_move(items: list[dict], dest_root: str, dest_rel: str) -> list[tuple[Path, Path]]:
    """Validate a move and return [(source, destination)]."""
    if not items:
        raise FsError("Nothing selected.")
    dest_dir = resolve(dest_root, dest_rel)
    if not dest_dir.is_dir():
        raise FsError("Destination folder not found.")
    protected, busy = _protected_paths(), _busy_paths()
    plan, names, sources = [], set(), []
    for item in items:
        rel = item.get("path") if isinstance(item, dict) else None
        if not rel:
            raise FsError("A root folder cannot be moved.")
        src = resolve(item.get("root", ""), rel)
        _require_changeable(src, protected, busy)
        dest = dest_dir / src.name
        if src.is_dir() and not _is_link(src) and _inside(_real(dest_dir), _real(src)):
            raise FsError(f"Cannot move folder '{src.name}' into itself.")
        if _abs(src.parent) == _abs(dest_dir):
            raise FsError(f"'{src.name}' is already in that folder.")
        if os.path.lexists(dest) or os.path.normcase(src.name) in names:
            raise FsError(f"'{src.name}' already exists in the destination.")
        key = _abs(src)
        if any(_inside(key, s) or _inside(s, key) for s in sources):
            raise FsError("The selection contains the same item twice.")
        _require_free(dest, busy)
        names.add(os.path.normcase(src.name))
        sources.append(key)
        plan.append((src, dest))
    return plan


def start_move_items(items: list[dict], dest_root: str, dest_rel: str) -> str:
    """Move files and folders in the background. Returns a job id."""
    with _change_lock:
        plan = plan_move(items, dest_root, dest_rel)
        job_id = uuid.uuid4().hex
        job = {
            "job_id": job_id, "status": "queued", "error": None,
            "current": "", "done": 0, "count": len(plan),
            "copied_bytes": 0, "total_bytes": 0,
            "_plan": [(str(s), str(d)) for s, d in plan], "_cancel": False,
        }
        with _jobs_lock:
            _jobs[job_id] = job
    threading.Thread(target=_move_worker, args=(job_id,), daemon=True).start()
    return job_id


class _Cancelled(Exception):
    pass


def _copy(src: str, dest: str, job: dict):
    """Copy a file, folder or link to dest, reporting progress."""
    if job["_cancel"]:
        raise _Cancelled
    if os.path.islink(src):
        target = os.readlink(src)
        if not os.path.isabs(target):      # a relative link would break once moved
            target = os.path.normpath(os.path.join(os.path.dirname(src), target))
        os.symlink(target, dest, target_is_directory=os.path.isdir(src))
    elif os.path.isdir(src):
        os.mkdir(dest)
        with os.scandir(src) as it:
            for e in list(it):
                _copy(e.path, os.path.join(dest, e.name), job)
        shutil.copystat(src, dest)
    else:
        with open(src, "rb") as fi, open(dest, "xb") as fo:
            while True:
                if job["_cancel"]:
                    raise _Cancelled
                chunk = fi.read(_CHUNK)
                if not chunk:
                    break
                fo.write(chunk)
                job["copied_bytes"] += len(chunk)
        shutil.copystat(src, dest)


def _move_one(src: str, dest: str, job: dict):
    if os.path.lexists(dest):
        raise FsError(f"'{os.path.basename(dest)}' already exists in the destination.")

    link = os.path.islink(src)
    relative_link = link and not os.path.isabs(os.readlink(src))
    if not relative_link:
        try:
            os.rename(src, dest)        # same disk: instant, nothing duplicated
            return
        except OSError as e:
            if e.errno != errno.EXDEV:
                raise

    # Another disk. Copy under a temporary name so ComfyUI never sees a partial
    # model, and keep the source until the copy is complete.
    tmp = f"{dest}.{job['job_id'][:8]}.moving"
    job["total_bytes"] += _measure(src)[2]
    try:
        _copy(src, tmp, job)
        if os.path.lexists(dest):
            raise FsError(f"'{os.path.basename(dest)}' appeared in the destination during the copy.")
        os.rename(tmp, dest)
    except BaseException:
        if os.path.lexists(tmp):
            _remove(tmp)
        raise
    _remove(src)


def _move_worker(job_id: str):
    with _jobs_lock:
        job = _jobs[job_id]
        job["status"] = "moving"
    try:
        for src, dest in job["_plan"]:
            if job["_cancel"]:
                raise _Cancelled
            job["current"] = os.path.basename(src)
            _move_one(src, dest, job)
            job["done"] += 1
        job["status"] = "done"
    except _Cancelled:
        job["status"] = "cancelled"
    except Exception as e:
        job["error"] = str(e)
        job["status"] = "error"
        print(f"[ModelDownloader] File manager move error: {e}")
