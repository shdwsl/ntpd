-- UI primitives for Lua views (ARCHITECTURE §6). A view returns a tree of these; Rust checks it
-- and serializes it for the UI, which draws it in an isolated shadow root. No HTML, no JS.
--
--   ui.card{ class = "book", ui.image(obj.cover), ui.title(obj.name), ui.prop(obj, "rating") }
--   ui.text("muted line", { muted = true })
--   ui.button{ label = "Done", on_click = function() set_status(obj, "DONE") end }
--
-- A table argument gives children (array part) and options (named keys); a plain first argument
-- is the main value (text, src, label…), and a table after it gives options.

ui = {}

local MAIN = {
	card = false,
	stack = false,
	row = false,
	grid = false,
	text = "text",
	title = "text",
	md = "text",
	image = "src",
	icon = "name",
	badge = "text",
	prop = "item",
	link = "text",
	progress = "value",
	divider = false,
	checkbox = "label",
	button = "label",
	status = "item",
}

for kind, main in pairs(MAIN) do
	ui[kind] = function(a, b)
		local n = { __ui = kind, props = {}, children = {} }
		local function take(t)
			-- In order, over holes: `cond and ui.badge(x)` is nil when cond is, and ipairs would
			-- stop there and drop what follows.
			local at = {}
			for k in pairs(t) do
				if type(k) == "number" then
					at[#at + 1] = k
				end
			end
			table.sort(at)
			for _, k in ipairs(at) do
				n.children[#n.children + 1] = t[k]
			end
			for k, v in pairs(t) do
				if type(k) ~= "number" then
					n.props[k] = v
				end
			end
		end
		if type(a) == "table" and a.__ui == nil and a.__ref == nil then
			take(a)
		elseif a ~= nil then
			if main then
				n.props[main] = a
			else
				n.children[1] = a
			end
			-- ui.prop(obj, "rating")
			if kind == "prop" and type(b) == "string" then
				n.props.key = b
				b = nil
			end
			if type(b) == "table" then
				take(b)
			end
		end
		if kind == "prop" and type(n.props.item) == "table" and n.props.key ~= nil then
			n.props.value = n.props.item[n.props.key]
		end
		if kind == "status" and type(n.props.item) == "table" then
			if n.props.status == nil then
				n.props.status = n.props.item.status
			end
			if n.props.content == nil then
				n.props.content = n.props.item.content
			end
		end
		return n
	end
end
