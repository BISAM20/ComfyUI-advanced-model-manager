"""aiohttp routes for the file manager (see file_manager.py)."""
import asyncio
from functools import partial

from aiohttp import web

from . import file_manager as fm

_PREFIX = "/modeldownloader/fs"


def _error(message: str, status: int) -> web.Response:
    return web.json_response({"error": message}, status=status)


async def _run(func, *args) -> web.Response:
    """Run a blocking file operation off the event loop and report errors."""
    try:
        result = await asyncio.get_event_loop().run_in_executor(None, partial(func, *args))
    except fm.FsError as e:
        return _error(str(e), 400)
    except PermissionError as e:
        return _error(f"Permission denied, or the file is in use by another program: {e}", 409)
    except OSError as e:
        return _error(str(e), 500)
    return web.json_response(result)


async def _body(request: web.Request):
    # Requiring JSON means another website cannot trigger a change with a plain
    # form post: the browser has to ask permission (CORS preflight) first.
    if request.content_type != "application/json":
        return None
    try:
        body = await request.json()
    except Exception:
        return None
    return body if isinstance(body, dict) else None


def _post(handler):
    async def wrapped(request: web.Request) -> web.Response:
        body = await _body(request)
        if body is None:
            return _error("Expected a JSON body", 400)
        return await handler(body)
    return wrapped


async def handle_roots(request: web.Request) -> web.Response:
    return await _run(fm.get_roots)


async def handle_list(request: web.Request) -> web.Response:
    q = request.rel_url.query
    return await _run(fm.list_dir, q.get("root", ""), q.get("path", ""))


async def handle_tree(request: web.Request) -> web.Response:
    return await _run(fm.list_tree)


@_post
async def handle_summary(body: dict) -> web.Response:
    return await _run(fm.summarize, body.get("root", ""), body.get("paths") or [])


@_post
async def handle_mkdir(body: dict) -> web.Response:
    return await _run(lambda: {"path": fm.make_dir(
        body.get("root", ""), body.get("path", ""), body.get("name", ""))})


@_post
async def handle_rename(body: dict) -> web.Response:
    return await _run(lambda: {"path": fm.rename(
        body.get("root", ""), body.get("path", ""), body.get("name", ""))})


@_post
async def handle_delete(body: dict) -> web.Response:
    return await _run(lambda: {"deleted": fm.delete(
        body.get("root", ""), body.get("paths") or [], body.get("recursive") is True)})


@_post
async def handle_move(body: dict) -> web.Response:
    dest = body.get("dest") or {}
    return await _run(lambda: {"job_id": fm.start_move_items(
        body.get("items") or [], dest.get("root", ""), dest.get("path", ""))})


async def handle_job(request: web.Request) -> web.Response:
    job = fm.get_job(request.match_info["job_id"])
    return web.json_response(job) if job else _error("Not found", 404)


async def handle_cancel_job(request: web.Request) -> web.Response:
    return web.json_response({"cancelled": fm.cancel_job(request.match_info["job_id"])})


def setup_file_manager_routes(app):
    r = app.router
    r.add_get   (f"{_PREFIX}/roots",        handle_roots)
    r.add_get   (f"{_PREFIX}/list",         handle_list)
    r.add_get   (f"{_PREFIX}/tree",         handle_tree)
    r.add_post  (f"{_PREFIX}/summary",      handle_summary)
    r.add_post  (f"{_PREFIX}/mkdir",        handle_mkdir)
    r.add_post  (f"{_PREFIX}/rename",       handle_rename)
    r.add_post  (f"{_PREFIX}/delete",       handle_delete)
    r.add_post  (f"{_PREFIX}/move",         handle_move)
    r.add_get   (f"{_PREFIX}/job/{{job_id}}", handle_job)
    r.add_delete(f"{_PREFIX}/job/{{job_id}}", handle_cancel_job)
