/**
 * File manager view: folder tree on the left, folder contents on the right.
 * Create, rename, move (buttons or drag and drop) and delete.
 *
 * Items are addressed as {root, path}; the backend (file_manager.py) decides
 * which roots exist and what may be changed.
 */

const API = "/modeldownloader/fs";
const DRAG_TYPE = "application/x-mdd-files";
const RENAME_NOTE = "Workflows that refer to the old name or folder will need the model re-selected.";

const join   = (path, name) => path && name ? `${path}/${name}` : path || name;
const parent = path => path.split("/").slice(0, -1).join("/");
const keyOf  = (root, path) => `${root}:${path}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function call(url, body, method = "POST") {
    const r = await fetch(url, body === undefined ? undefined : {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    let data = null;
    try { data = await r.json(); } catch(_) {}
    if (!r.ok) {
        if (data?.error) throw new Error(data.error);
        throw new Error(r.status === 404 || r.status === 405
            ? "File manager routes are missing. Restart ComfyUI."
            : `Server returned HTTP ${r.status}`);
    }
    return data;
}

export class FileManagerView {
    /**
     * @param ui        {el, btn, fmt} helpers shared with the main dialog
     * @param leftList  left panel container
     * @param content   right panel container
     * @param getQuery  current search box text
     * @param isActive  true while the File Manager mode is shown
     * @param onChanged called after files changed on disk
     */
    constructor({ ui, leftList, content, getQuery, isActive, onChanged }) {
        Object.assign(this, { ui, leftList, content, getQuery, isActive, onChanged });
        this.roots = [];
        this.tree = [];
        this.root = "models";
        this.path = "";
        this.entries = [];
        this.selected = new Set();              // names in the current folder
        this.expanded = new Set(["models:"]);   // tree nodes that are open
        this.error = "";
        this.job = null;                        // running move
        this.modals = new Set();
        this._seq = 0;
    }

    // ── Loading ────────────────────────────────────────────────────────────────

    async reload() {
        try {
            [this.roots, this.tree] = await Promise.all([
                call(`${API}/roots`), call(`${API}/tree`)]);
            if (!this.roots.some(r => r.id === this.root)) {
                this.root = this.roots[0]?.id || "models";
                this.path = "";
            }
            // The current folder may have been renamed or removed meanwhile
            while (this.path && !this.tree.some(t => t.root === this.root && t.path === this.path))
                this.path = parent(this.path);
        } catch(e) {
            this.error = e.message;
        }
        this.renderTree();
        await this.openFolder(this.root, this.path, true);
    }

    async openFolder(root, path, keepSelection = false) {
        const seq = ++this._seq;
        const moved = root !== this.root || path !== this.path;
        this.root = root;
        this.path = path;
        if (moved || !keepSelection) this.selected.clear();
        // Keep the branch leading here open in the tree
        const parts = path ? path.split("/") : [];
        for (let i = 0; i < parts.length; i++)
            this.expanded.add(keyOf(root, parts.slice(0, i).join("/")));

        let entries = [], error = "";
        try {
            const d = await call(`${API}/list?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`);
            entries = d.entries;
        } catch(e) {
            error = e.message;
        }
        if (seq !== this._seq) return;          // a newer folder was opened
        this.entries = entries;
        this.error = error;
        const names = new Set(entries.map(e => e.name));
        for (const n of this.selected) if (!names.has(n)) this.selected.delete(n);
        this.renderTree();
        this.render();
    }

    // ── Left: folder tree ──────────────────────────────────────────────────────

    renderTree() {
        if (!this.isActive()) return;
        const { el } = this.ui;
        const scroller = this.leftList.parentElement;
        const scroll = scroller?.scrollTop;
        this.leftList.innerHTML = "";

        const hasChildren = new Set(this.tree.filter(t => t.path)
            .map(t => keyOf(t.root, parent(t.path))));

        for (const node of this.tree) {
            const parts = node.path ? node.path.split("/") : [];
            // Show a node only when every folder above it is expanded
            if (!parts.every((_, i) => this.expanded.has(keyOf(node.root, parts.slice(0, i).join("/")))))
                continue;

            const key = keyOf(node.root, node.path);
            const open = this.expanded.has(key);
            const current = node.root === this.root && node.path === this.path;
            const rootInfo = this.roots.find(r => r.id === node.root);
            const item = el("div", { style: {
                display: "flex", alignItems: "center", gap: "5px", cursor: "pointer",
                padding: `4px 8px 4px ${8 + parts.length * 14}px`, fontSize: "12px",
                color: "#c8d6e5", background: current ? "#1e3a5f" : "transparent",
                fontWeight: node.path ? "400" : "700", whiteSpace: "nowrap",
            }});
            const arrow = el("span", { style: { width: "12px", color: "#667" } },
                [hasChildren.has(key) ? (open ? "▾" : "▸") : ""]);
            arrow.addEventListener("click", e => {
                e.stopPropagation();
                open ? this.expanded.delete(key) : this.expanded.add(key);
                this.renderTree();
            });
            item.appendChild(arrow);
            item.appendChild(el("span", {}, [node.path ? "📁" : "🗄️"]));
            item.appendChild(el("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } },
                [node.path ? parts[parts.length - 1] : node.root_label]));
            item.title = join(rootInfo?.path || "", node.path);
            item.addEventListener("click", () => {
                this.expanded.add(key);
                this.openFolder(node.root, node.path);
            });
            this._dropTarget(item, node.root, node.path);
            this.leftList.appendChild(item);
        }
        if (scroller) scroller.scrollTop = scroll;
    }

    // ── Right: folder contents ─────────────────────────────────────────────────

    _visible() {
        const words = this.getQuery().toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length) return this.entries;
        return this.entries.filter(e => words.every(w => e.name.toLowerCase().includes(w)));
    }

    render() {
        if (!this.isActive()) return;
        const { el, fmt } = this.ui;
        const visible = this._visible();
        // Never act on items the search box is hiding
        const shown = new Set(visible.map(e => e.name));
        for (const n of this.selected) if (!shown.has(n)) this.selected.delete(n);

        this.content.innerHTML = "";
        const head = el("div", { style: {
            position: "sticky", top: "0", zIndex: "10", background: "#10101c",
            borderBottom: "1px solid #1e1e2e",
        }});
        head.appendChild(this._pathBar());
        this.jobBar = el("div", { style: { display: "none", padding: "0 16px 8px",
            alignItems: "center", gap: "10px", fontSize: "11px", color: "#7ec8e3" } });
        head.appendChild(this.jobBar);
        this._paintJob();

        // Select-all and actions on the selection
        const selectable = visible.filter(e => !e.protected);
        const bar = el("div", { style: { display: "flex", alignItems: "center", gap: "10px",
            padding: "5px 16px", borderTop: "1px solid #1e1e2e", minHeight: "34px" } });
        const all = el("input", { type: "checkbox" });
        all.checked = selectable.length > 0 && selectable.every(e => this.selected.has(e.name));
        all.disabled = !selectable.length;
        all.addEventListener("change", () => {
            this.selected = new Set(all.checked ? selectable.map(e => e.name) : []);
            this.render();
        });
        bar.appendChild(all);
        bar.appendChild(el("span", { style: { flex: "1", fontSize: "11px", color: "#667" } },
            [this.selected.size ? `${this.selected.size} selected` : plural(visible.length, "item")]));
        if (this.selected.size) {
            bar.appendChild(this._action("➜ Move to…", () => this._moveDialog([...this.selected])));
            bar.appendChild(this._action("🗑 Delete", () => this._delete([...this.selected]), true));
        }
        head.appendChild(bar);
        this.content.appendChild(head);

        if (this.error)
            this.content.appendChild(el("div", { style: { padding: "14px 16px", color: "#f87171" } },
                [`⚠ ${this.error}`]));

        if (!visible.length && !this.error)
            this.content.appendChild(el("div", {
                style: { padding: "30px", color: "#556", textAlign: "center" } },
                [this.entries.length ? "Nothing matches the filter." : "This folder is empty."]));

        for (const entry of visible) this.content.appendChild(this._row(entry, fmt));
    }

    _pathBar() {
        const { el } = this.ui;
        const bar = el("div", { style: { display: "flex", alignItems: "center", gap: "6px",
            padding: "9px 16px", flexWrap: "wrap" } });
        const rootInfo = this.roots.find(r => r.id === this.root);
        const parts = this.path ? this.path.split("/") : [];
        const crumbs = el("div", { style: { flex: "1", display: "flex", flexWrap: "wrap",
            alignItems: "center", gap: "3px", fontSize: "13px" } });
        [rootInfo?.label || this.root, ...parts].forEach((name, i) => {
            if (i) crumbs.appendChild(el("span", { style: { color: "#445" } }, ["/"]));
            const path = parts.slice(0, i).join("/");
            const c = el("span", { style: { cursor: "pointer", padding: "2px 5px", borderRadius: "4px",
                color: "#7ec8e3", fontWeight: i === parts.length ? "700" : "400" } }, [name]);
            c.addEventListener("click", () => this.openFolder(this.root, path));
            this._dropTarget(c, this.root, path);
            crumbs.appendChild(c);
        });
        crumbs.title = join(rootInfo?.path || "", this.path);
        bar.appendChild(crumbs);
        if (this.path)
            bar.appendChild(this._action("⬆ Up", () => this.openFolder(this.root, parent(this.path))));
        bar.appendChild(this._action("➕ New folder", () => this._newFolder()));
        bar.appendChild(this._action("⟳", () => this.reload()));
        return bar;
    }

    _row(entry, fmt) {
        const { el } = this.ui;
        const isDir = entry.type === "dir";
        const path = join(this.path, entry.name);
        const checked = this.selected.has(entry.name);
        const row = el("div", { style: { display: "flex", alignItems: "center", gap: "10px",
            padding: "6px 16px", borderBottom: "1px solid #14141f",
            background: checked ? "#14233a" : "transparent" } });

        const box = el("input", { type: "checkbox" });
        box.checked = checked;
        box.disabled = entry.protected;
        box.addEventListener("change", () => {
            box.checked ? this.selected.add(entry.name) : this.selected.delete(entry.name);
            this.render();
        });
        row.appendChild(box);
        row.appendChild(el("span", { style: { minWidth: "20px" } }, [isDir ? "📁" : "📄"]));

        // Model names are long and differ at the end, so wrap instead of cutting off
        const name = el("div", { style: { flex: "1", minWidth: "0", wordBreak: "break-all",
            color: isDir ? "#c8d6e5" : "#86efac",
            cursor: isDir ? "pointer" : "default" } },
            [entry.name + (entry.link ? "  ↪ link" : "")]);
        name.title = `${entry.name}\nModified ${new Date(entry.mtime * 1000).toLocaleString()}`;
        if (isDir) name.addEventListener("click", () => this.openFolder(this.root, path));
        row.appendChild(name);

        row.appendChild(el("span", { style: { minWidth: "70px", textAlign: "right",
            fontSize: "11px", color: "#667" } }, [isDir ? "" : (entry.size ? fmt(entry.size) : "0 B")]));
        const actions = el("div", { style: { display: "flex", gap: "5px", minWidth: "104px",
            justifyContent: "flex-end" } });
        if (entry.protected) {
            const lock = el("span", { style: { color: "#556" } }, ["🔒"]);
            lock.title = "ComfyUI depends on this folder, so it cannot be renamed, moved or deleted.";
            actions.appendChild(lock);
        } else {
            actions.appendChild(this._action("✏️", () => this._rename(entry), false, "Rename"));
            actions.appendChild(this._action("➜", () => this._moveDialog([entry.name]), false, "Move to…"));
            actions.appendChild(this._action("🗑", () => this._delete([entry.name]), true, "Delete"));
            row.draggable = true;
            row.addEventListener("dragstart", e => {
                const names = this.selected.has(entry.name) ? [...this.selected] : [entry.name];
                e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(this._items(names)));
                e.dataTransfer.effectAllowed = "move";
            });
        }
        row.appendChild(actions);
        if (isDir) this._dropTarget(row, this.root, path);
        return row;
    }

    _action(label, onClick, danger = false, title = "") {
        const b = this.ui.btn(label, {
            padding: "3px 9px", fontSize: "11px", whiteSpace: "nowrap",
            ...(danger ? { background: "#3d0f0f", border: "1px solid #7c2020", color: "#f87171" } : {}),
        }, onClick);
        if (title) b.title = title;
        return b;
    }

    /** Let files dragged from the list be dropped on a folder. */
    _dropTarget(node, root, path) {
        const mark = on => { node.style.outline = on ? "1px dashed #4a9eff" : ""; };
        node.addEventListener("dragover", e => {
            if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
            e.preventDefault();
            e.stopPropagation();
            mark(true);
        });
        node.addEventListener("dragleave", () => mark(false));
        node.addEventListener("drop", async e => {
            const raw = e.dataTransfer.getData(DRAG_TYPE);
            if (!raw) return;
            e.preventDefault();
            e.stopPropagation();
            mark(false);
            const items = JSON.parse(raw);
            // Dropping a folder on itself, or a file where it already is, does nothing
            if (items.some(i => i.root === root && (i.path === path || parent(i.path) === path))) return;
            const what = items.length === 1 ? `"${items[0].path.split("/").pop()}"` : plural(items.length, "item");
            const where = join(this.roots.find(r => r.id === root)?.label || root, path);
            if (await this._confirm("Move", `Move ${what} to ${where}?`, "Move", RENAME_NOTE))
                this._move(items, { root, path });
        });
    }

    _items(names) {
        return names.map(n => ({ root: this.root, path: join(this.path, n) }));
    }

    // ── Operations ─────────────────────────────────────────────────────────────

    async _newFolder() {
        const root = this.root, path = this.path;
        await this._ask("New folder", "", "Create", async name => {
            await call(`${API}/mkdir`, { root, path, name });
            this.expanded.add(keyOf(root, path));
            await this._changed();
        });
    }

    async _rename(entry) {
        const root = this.root, path = join(this.path, entry.name);
        const ext = n => entry.type === "file" && n.includes(".") ? n.slice(n.lastIndexOf(".")).toLowerCase() : "";
        await this._ask(`Rename "${entry.name}"`, entry.name, "Rename", async name => {
            if (name === entry.name) return;
            if (ext(name) !== ext(entry.name) &&
                !await this._confirm("Change extension?",
                    `The extension changes from "${ext(entry.name)}" to "${ext(name)}". ` +
                    "ComfyUI may stop listing this file.", "Rename anyway"))
                return;
            await call(`${API}/rename`, { root, path, name });
            this.selected.delete(entry.name);
            await this._changed();
        }, entry.type === "file", RENAME_NOTE);
    }

    async _delete(names) {
        const root = this.root, paths = names.map(n => join(this.path, n));
        try {
            const s = await call(`${API}/summary`, { root, paths });
            const what = names.length === 1 ? `"${names[0]}"` : plural(names.length, "item");
            const detail = `This removes ${plural(s.files, "file")} and ${plural(s.folders, "folder")} ` +
                           `(${s.size ? this.ui.fmt(s.size) : "0 B"}).`;
            if (!await this._confirm("Delete permanently?", `Delete ${what}? ${detail}`,
                                     "Delete", "This cannot be undone.", true)) return;
            await call(`${API}/delete`, { root, paths, recursive: true });
        } catch(e) {
            await this._alert("Delete failed", e.message);
        }
        await this._changed();
    }

    async _moveDialog(names) {
        const items = this._items(names);
        const dest = await this._pickFolder(items);
        if (dest) this._move(items, dest);
    }

    async _move(items, dest) {
        if (this.job) {
            await this._alert("Please wait", "Another move is still running.");
            return;
        }
        this.job = { id: null, text: "Moving…" };
        this._paintJob();
        try {
            const { job_id } = await call(`${API}/move`, { items, dest });
            this.job.id = job_id;
            let state;
            do {
                await new Promise(r => setTimeout(r, 300));
                state = await call(`${API}/job/${job_id}`);
                const pct = state.total_bytes
                    ? ` · copying ${Math.min(100, Math.round(state.copied_bytes / state.total_bytes * 100))}%` : "";
                this.job.text = `Moving ${state.current} (${Math.min(state.done + 1, state.count)}/${state.count})${pct}`;
                this._paintJob();
            } while (state.status === "queued" || state.status === "moving");
            this.job = null;
            if (state.status !== "done")
                await this._alert(state.status === "cancelled" ? "Move cancelled" : "Move failed",
                    `${state.done} of ${state.count} moved.` + (state.error ? ` ${state.error}` : ""));
        } catch(e) {
            this.job = null;
            await this._alert("Move failed", e.message);
        }
        this.selected.clear();
        await this._changed();
    }

    _paintJob() {
        const bar = this.jobBar;
        if (!bar) return;
        bar.style.display = this.job ? "flex" : "none";
        if (!this.job) return;
        bar.innerHTML = "";
        bar.appendChild(this.ui.el("span", { style: { flex: "1" } }, [this.job.text]));
        const id = this.job.id;
        if (id) {
            const stop = this._action("Cancel", () => fetch(`${API}/job/${id}`, { method: "DELETE" }), true);
            // pointerdown, because the bar is rebuilt on every poll
            stop.addEventListener("pointerdown", () => stop.click());
            bar.appendChild(stop);
        }
    }

    async _changed() {
        await this.reload();
        try { await this.onChanged(); } catch(_) {}
    }

    // ── Dialogs ────────────────────────────────────────────────────────────────

    /** Base modal. `done(value)` closes it and resolves the promise. */
    _modal(title, build) {
        const { el } = this.ui;
        return new Promise(resolve => {
            const overlay = el("div", { style: { position: "fixed", inset: "0", zIndex: "10002",
                background: "rgba(0,0,0,0.6)", display: "flex",
                alignItems: "center", justifyContent: "center" } });
            const box = el("div", { className: "mdd-dialog", style: {
                width: "min(460px,92vw)", maxHeight: "80vh", background: "#1a1a2e", color: "#e0e0e0",
                border: "1px solid #333", borderRadius: "10px", padding: "16px",
                display: "flex", flexDirection: "column", gap: "10px",
                fontFamily: "system-ui,sans-serif", fontSize: "13px" } });
            box.appendChild(el("div", { style: { fontWeight: "700", wordBreak: "break-all" } }, [title]));
            const close = value => {
                if (!this.modals.delete(close)) return;
                overlay.remove();
                resolve(value);
            };
            this.modals.add(close);
            // Keep ComfyUI's canvas shortcuts from reacting to typing here
            overlay.addEventListener("keydown", e => {
                e.stopPropagation();
                if (e.key === "Escape") close(null);
            });
            overlay.addEventListener("mousedown", e => { if (e.target === overlay) close(null); });
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            build(box, close);
        });
    }

    closeModals() {
        for (const close of [...this.modals]) close(null);
    }

    _buttons(...buttons) {
        return this.ui.el("div", { style: { display: "flex", gap: "8px", justifyContent: "flex-end" } }, buttons);
    }

    _text(text, color = "#c8d6e5") {
        return this.ui.el("div", { style: { color, lineHeight: "1.5", wordBreak: "break-word" } }, [text]);
    }

    /** Name prompt. Stays open and shows the message if `submit` fails. */
    _ask(title, value, okLabel, submit, selectStem = false, note = "") {
        return this._modal(title, (box, close) => {
            const input = this.ui.el("input", { type: "text", style: { padding: "7px 10px",
                background: "#0d1117", border: "1px solid #30363d", borderRadius: "6px",
                color: "#e0e0e0", fontSize: "13px" } });
            input.value = value;
            const error = this._text("", "#f87171");
            const ok = this._action(okLabel, async () => {
                if (ok.disabled) return;
                ok.disabled = true;
                error.textContent = "";
                try {
                    await submit(input.value.trim());
                    close(true);
                } catch(e) {
                    error.textContent = e.message;
                    ok.disabled = false;
                }
            });
            input.addEventListener("keydown", e => { if (e.key === "Enter") ok.click(); });
            box.append(input, ...(note ? [this._text(note, "#778")] : []), error,
                this._buttons(this._action("Cancel", () => close(null)), ok));
            setTimeout(() => {
                input.focus();
                const dot = input.value.lastIndexOf(".");
                if (selectStem && dot > 0) input.setSelectionRange(0, dot);
                else input.select();
            }, 20);
        });
    }

    async _confirm(title, message, okLabel, note = "", danger = false) {
        return await this._modal(title, (box, close) => {
            const ok = this._action(okLabel, () => close(true), danger);
            const cancel = this._action("Cancel", () => close(false));
            box.append(this._text(message), ...(note ? [this._text(note, "#778")] : []),
                this._buttons(cancel, ok));
            setTimeout(() => (danger ? cancel : ok).focus(), 20);
        }) === true;
    }

    _alert(title, message) {
        return this._modal(title, (box, close) => {
            const ok = this._action("OK", () => close(true));
            box.append(this._text(message), this._buttons(ok));
            setTimeout(() => ok.focus(), 20);
        });
    }

    /** Choose a destination folder, with a filter box. */
    async _pickFolder(items) {
        try { this.tree = await call(`${API}/tree`); } catch(_) {}
        const { el } = this.ui;
        // Leave out the current folder, and the moved folders and their contents
        const choices = this.tree.filter(t =>
            !(t.root === this.root && t.path === this.path) &&
            !items.some(i => i.root === t.root && (t.path === i.path || t.path.startsWith(i.path + "/"))));
        const label = t => join(t.root_label, t.path);

        return this._modal(`Move ${plural(items.length, "item")} to…`, (box, close) => {
            const input = el("input", { type: "text", placeholder: "Filter folders…", style: {
                padding: "7px 10px", background: "#0d1117", border: "1px solid #30363d",
                borderRadius: "6px", color: "#e0e0e0" } });
            const list = el("div", { style: { overflowY: "auto", height: "320px",
                border: "1px solid #2a2a3e", borderRadius: "6px" } });
            const paint = () => {
                const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
                const hits = choices.filter(t => words.every(w => label(t).toLowerCase().includes(w)));
                list.innerHTML = "";
                for (const t of hits) {
                    const item = el("div", { style: { padding: "5px 10px", cursor: "pointer",
                        fontSize: "12px", wordBreak: "break-all" } }, [`📁 ${label(t)}`]);
                    item.addEventListener("mouseenter", () => { item.style.background = "#1e3a5f"; });
                    item.addEventListener("mouseleave", () => { item.style.background = ""; });
                    item.addEventListener("click", () => close({ root: t.root, path: t.path }));
                    list.appendChild(item);
                }
                if (!hits.length) list.appendChild(el("div",
                    { style: { padding: "14px", color: "#667" } }, ["No folder matches."]));
            };
            input.addEventListener("input", paint);
            input.addEventListener("keydown", e => { if (e.key === "Enter") list.firstChild?.click(); });
            box.append(input, list, this._text(RENAME_NOTE, "#778"),
                this._buttons(this._action("Cancel", () => close(null))));
            paint();
            setTimeout(() => input.focus(), 20);
        });
    }
}
