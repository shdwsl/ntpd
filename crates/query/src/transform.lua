-- Edit functions for transformations (ARCHITECTURE §8). They record changes; the core shows
-- them as a preview and applies them as one undo step. Items come from the query API.

function set(item, key, value)
	__set(item, key, value)
end

function set_content(item, text)
	__set_content(item, text)
end

function content(item)
	return __content(item)
end

-- Lua pattern replacement in the block's text.
function replace(item, pattern, repl)
	local c = __content(item)
	local n = string.gsub(c, pattern, repl)
	if n ~= c then
		__set_content(item, n)
	end
end

local function tag_text(tag)
	if string.find(tag, "[%s,;!?\"'()%[%]{}<>`#]") then
		return "#[[" .. tag .. "]]"
	end
	return "#" .. tag
end

-- Byte ranges of `#tag` / `#[[tag]]` in the text, case-insensitively.
local function tag_ranges(c, tag)
	local out = {}
	local lc, lt = string.lower(c), string.lower(tag)
	for _, t in ipairs({ "#[[" .. lt .. "]]", "#" .. lt }) do
		local from = 1
		while true do
			local i, j = string.find(lc, t, from, true)
			if not i then
				break
			end
			local before = i == 1 and " " or string.sub(lc, i - 1, i - 1)
			local after = string.sub(lc, j + 1, j + 1)
			local starts = string.match(before, "%s") ~= nil
			local ends = string.sub(t, 2, 2) == "[" or after == "" or string.match(after, "[%s,;!?\"'()%[%]{}<>`]") ~= nil
			if starts and ends then
				out[#out + 1] = { i, j }
			end
			from = j + 1
		end
	end
	table.sort(out, function(a, b)
		return a[1] < b[1]
	end)
	return out
end

-- Pages keep tags in frontmatter `tags`.
local function page_tag(item, tag, add)
	local tags, out, found = __page_tags(item), {}, false
	for _, t in ipairs(tags) do
		if string.lower(t) == string.lower(tag) then
			found = true
			if add then
				out[#out + 1] = t
			end
		else
			out[#out + 1] = t
		end
	end
	if add and not found then
		out[#out + 1] = tag
	end
	if add ~= found then
		__set(item, "tags", #out > 0 and out or nil)
	end
end

function add_tag(item, tag)
	if item.kind == "page" then
		return page_tag(item, tag, true)
	end
	local c = __content(item)
	if #tag_ranges(c, tag) == 0 then
		local first, rest = string.match(c, "^([^\n]*)(.*)$")
		__set_content(item, (first == "" and "" or first .. " ") .. tag_text(tag) .. rest)
	end
end

function remove_tag(item, tag)
	if item.kind == "page" then
		return page_tag(item, tag, false)
	end
	local c = __content(item)
	local ranges = tag_ranges(c, tag)
	if #ranges == 0 then
		return
	end
	for k = #ranges, 1, -1 do
		local i, j = ranges[k][1], ranges[k][2]
		if i > 1 and string.sub(c, i - 1, i - 1) == " " then
			i -= 1
		end
		c = string.sub(c, 1, i - 1) .. string.sub(c, j + 1)
	end
	__set_content(item, (string.gsub(c, "^%s+", "")))
end

-- Workflow marker, checked against the block's workflow; nil removes it.
function set_status(item, status)
	__set_status(item, status)
end

function delete(item)
	__delete(item)
end

-- New block at the end of a page (by name or item); creates the page if needed.
function append(page, text)
	__append(page, text)
end

function insert_after(item, text)
	__insert_after(item, text)
end

function create_page(name)
	__create_page(name)
end

function rename(page, to)
	__rename(page, to)
end
