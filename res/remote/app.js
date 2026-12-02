// Touch surface app: pages of controls in a grid, a built-in Patches page, and the layout editor.
//
// Layout format (stored in the patch as "remoteSurface", see docs/ARCHITECTURE.md):
// {format: 1, pages: [{name, cols, rows, controls: [{type, col, row, w, h, label, color, ...}]}]}
import {Rack} from "./rack.js";
import {createControl} from "./controls.js";
import {Editor} from "./editor.js";
import {h} from "./dom.js";

const rack = new Rack();
const params = new URLSearchParams(location.search);
// ?lock hides the edit button, e.g. on a stage touchscreen when layouts are edited from a laptop
const locked = params.has("lock");

const state = {
	surface: {format: 1, pages: []},
	pageIndex: 0,
	editing: false,
};
let editor = null;
let byKey = new Map();
const dirty = new Set();

const $ = (sel) => document.querySelector(sel);


export function toast(message) {
	const el = $("#toast");
	el.textContent = message;
	el.classList.add("show");
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => el.classList.remove("show"), 3000);
}


function normalize(surface) {
	const s = surface && typeof surface === "object" ? surface : {};
	s.format = 1;
	s.pages = Array.isArray(s.pages) ? s.pages : [];
	for (const p of s.pages) {
		p.cols = p.cols || 4;
		p.rows = p.rows || 2;
		p.controls = Array.isArray(p.controls) ? p.controls : [];
	}
	return s;
}


async function loadSurface() {
	const r = await rack.request("getSurface");
	state.surface = normalize(r.surface);
	state.pageIndex = Math.min(state.pageIndex, state.surface.pages.length);
	render();
}


function renderTabs() {
	const tabs = $("#tabs");
	tabs.innerHTML = "";
	// While editing, show the editor's working copy
	const pages = (state.editing ? editor.surface : state.surface).pages;
	pages.forEach((p, i) => {
		tabs.append(h("button", {
			class: "tab" + (i === state.pageIndex ? " on" : ""),
			onclick: () => { state.pageIndex = i; render(); },
		}, p.name || `Page ${i + 1}`));
	});
	if (state.editing) {
		tabs.append(h("button", {class: "tab add", onclick: () => editor.addPage()}, "+ Page"));
	}
	else {
		tabs.append(h("button", {
			class: "tab patches" + (state.pageIndex === pages.length ? " on" : ""),
			onclick: () => { state.pageIndex = pages.length; render(); },
		}, "Patches"));
	}
	tabs.append(h("span", {class: "spacer"}));
	const patch = rack.info && rack.info.patch ? rack.info.patch.split("/").pop().replace(/\.vcv$/, "") : "unsaved patch";
	tabs.append(h("span", {class: "patch-name"}, patch));
	if (!locked && !state.editing)
		tabs.append(h("button", {class: "tab edit", title: "Edit layout", onclick: startEditing}, "Edit"));
}


function placeInGrid(el, c) {
	el.style.gridColumn = `${(c.col || 0) + 1} / span ${c.w || 1}`;
	el.style.gridRow = `${(c.row || 0) + 1} / span ${c.h || 1}`;
}


function renderPage() {
	const main = $("#page");
	main.innerHTML = "";
	main.className = "";
	main.removeAttribute("style");
	byKey = new Map();
	const pages = state.surface.pages;

	if (state.pageIndex >= pages.length) {
		renderPatchesPage(main);
		return;
	}
	const page = pages[state.pageIndex];
	main.className = "grid";
	main.style.gridTemplateColumns = `repeat(${page.cols}, minmax(0, 1fr))`;
	main.style.gridTemplateRows = `repeat(${page.rows}, minmax(0, 1fr))`;
	for (const c of page.controls) {
		const ctl = createControl(rack, c, toast);
		placeInGrid(ctl.el, c);
		main.append(ctl.el);
		for (const k of ctl.keys) {
			if (!byKey.has(k)) byKey.set(k, []);
			byKey.get(k).push(ctl);
		}
	}
}


async function renderPatchesPage(main) {
	main.className = "patches-page";
	if (!state.surface.pages.length && !locked) {
		main.append(h("div", {class: "welcome"},
			h("h2", {}, "No touch layout in this patch yet"),
			h("p", {}, "Build one: pick a module to generate a page from its knobs, or place controls by hand."),
			h("button", {class: "primary", onclick: startEditing}, "Build a layout")));
	}
	const list = h("div", {class: "patch-list"}, h("p", {class: "dim"}, "Loading patches…"));
	const save = h("button", {onclick: savePatch}, "Save patch");
	main.append(h("div", {class: "patch-head"}, h("h2", {}, "Patches"), save), list);
	try {
		const r = await rack.request("listPatches");
		list.innerHTML = "";
		if (!r.patches.length)
			list.append(h("p", {class: "dim"}, `No patches yet. Save .vcv files into ${r.dir}`));
		for (const name of r.patches) {
			const ctl = createControl(rack, {type: "patch", name, label: name.replace(/\.vcv$/, "")}, toast);
			if (r.current && r.current.endsWith("/" + name)) ctl.el.classList.add("current");
			list.append(ctl.el);
		}
	}
	catch (e) {
		list.innerHTML = "";
		list.append(h("p", {class: "dim"}, e.message));
	}
}


async function savePatch() {
	try {
		await rack.request("savePatch");
		toast("Patch saved");
	}
	catch (e) {
		toast(e.message);
	}
}


function render() {
	renderTabs();
	if (state.editing) editor.render(state.pageIndex);
	else renderPage();
}


function startEditing() {
	state.editing = true;
	if (state.pageIndex >= state.surface.pages.length) state.pageIndex = Math.max(0, state.surface.pages.length - 1);
	editor = new Editor({
		rack,
		toast,
		container: $("#page"),
		surface: structuredClone(state.surface),
		setPage(i) { state.pageIndex = i; render(); },
		refreshTabs: renderTabs,
		async done(surface) {
			try {
				await rack.setSurface(surface);
			}
			catch (e) {
				toast("Could not save layout: " + e.message);
				return;
			}
			state.surface = normalize(surface);
			state.editing = false;
			editor = null;
			render();
			if (rack.info && rack.info.patch) {
				try {
					await rack.request("savePatch");
					toast("Layout saved to the patch");
				}
				catch (e) {
					toast("Layout kept, but the patch file wasn't saved: " + e.message);
				}
			}
			else {
				toast("Layout kept. Save the patch in Rack to store it in a file.");
			}
		},
		cancel() {
			state.editing = false;
			editor = null;
			render();
		},
	});
	render();
}


// Redraw only the controls whose params changed, once per frame
rack.addEventListener("values", (e) => {
	if (state.editing) return;
	const first = dirty.size === 0;
	for (const k of e.detail) dirty.add(k);
	if (first)
		requestAnimationFrame(() => {
			for (const k of dirty)
				for (const ctl of byKey.get(k) || []) ctl.update();
			dirty.clear();
		});
});

rack.addEventListener("modules", () => {
	if (state.editing) editor.modulesChanged();
	else render();
});

rack.addEventListener("surface", () => {
	if (state.editing) toast("The layout was changed from another screen. Your edits will replace it when you press Done.");
	else loadSurface();
});

rack.addEventListener("connection", (e) => {
	document.body.classList.toggle("offline", !e.detail);
	if (e.detail) loadSurface().catch((err) => toast(err.message));
});

if (locked) document.body.classList.add("locked");
rack.connect();
