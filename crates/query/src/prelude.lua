-- Query builder for query blocks (ARCHITECTURE §8). Sources come from Rust (__pages, __blocks,
-- __objects, __tasks, __search, __is_a); everything here works on arrays of item tables.
-- Items: kind, name, page, content, id, types, tags, status, category, and their properties.

local Query = {}
Query.__index = Query

local function q(items)
	return setmetatable({ __query = true, items = items }, Query)
end

Query.__len = function(self)
	return #self.items
end
-- `for b in objects("Book") do … end` goes over the items themselves.
Query.__iter = function(self)
	local i, items = 0, self.items
	return function()
		i += 1
		return items[i]
	end
end

local function num(v)
	if type(v) == "number" then
		return v
	end
	if type(v) == "string" then
		return tonumber(v)
	end
	return nil
end

local function str(v)
	if v == nil or type(v) == "table" then
		return nil
	end
	return string.lower(tostring(v))
end

local function clean_ref(v)
	if type(v) ~= "string" then
		return nil
	end
	local wiki = string.match(v, "^%s*%[%[(.-)%]%]%s*$")
	if wiki then
		return string.lower(wiki)
	end
	local tag = string.match(v, "^%s*#([^%s#].-)%s*$")
	if tag then
		return string.lower(tag)
	end
	return nil
end

local function eq(a, b)
	if type(a) == "table" then
		if a.__ref then
			a = a.name
		else
			for _, x in ipairs(a) do
				if eq(x, b) then
					return true
				end
			end
			return false
		end
	end
	if type(b) == "table" and b.__ref then
		b = b.name
	end
	local na, nb = num(a), num(b)
	if na and nb then
		return na == nb
	end
	if type(b) == "boolean" then
		return (str(a) == "true") == b
	end
	if a == nil or b == nil then
		return false
	end
	return (clean_ref(a) or str(a)) == (clean_ref(b) or str(b))
end

-- -1 / 0 / 1, or nil when either side is missing.
local function cmp(a, b)
	local na, nb = num(a), num(b)
	if na and nb then
		return na < nb and -1 or (na > nb and 1 or 0)
	end
	local sa, sb = str(a), str(b)
	if sa == nil or sb == nil then
		return nil
	end
	return sa < sb and -1 or (sa > sb and 1 or 0)
end

local function has(a, b)
	if type(a) == "table" then
		return eq(a, b)
	end
	if a == nil then
		return false
	end
	for part in string.gmatch(tostring(a), "[^,]+") do
		if eq(string.match(part, "^%s*(.-)%s*$"), b) then
			return true
		end
	end
	return false
end

local function field(item, key)
	if key == "type" then
		return rawget(item, "types")
	end
	return rawget(item, key)
end

-- `author.country`: follows ref properties (page names) up to three steps.
local pages_by_name = {}
local function follow(v)
	if type(v) == "table" then
		v = v[1]
	end
	if type(v) ~= "string" then
		return nil
	end
	local name = string.match(v, "^%s*%[%[(.-)%]%]%s*$") or string.match(v, "^%s*#?(.-)%s*$")
	local key = string.lower(name)
	if pages_by_name[key] == nil then
		pages_by_name[key] = __page(name) or false
	end
	return pages_by_name[key] or nil
end

local function get(item, key)
	if not string.find(key, ".", 1, true) then
		return field(item, key)
	end
	local parts = string.split(key, ".")
	if #parts > 4 then
		error("path " .. key .. " is deeper than 3 refs", 0)
	end
	local v = item
	for i, k in ipairs(parts) do
		if i > 1 then
			v = follow(v)
		end
		if v == nil then
			return nil
		end
		v = field(v, k)
	end
	return v
end

-- Dates: `2026-10-30`, `[[2026-10-30]]`; relative: today, yesterday, tomorrow, -7d, +2w, -1m,
-- +1y, start_of_week, start_of_month, start_of_year. Compared as day numbers.
local function day(t)
	return math.floor(os.time({ year = t.year, month = t.month, day = t.day, hour = 12 }) / 86400)
end

local function date(v, relative)
	if type(v) == "table" then
		v = v[1]
	end
	if type(v) ~= "string" then
		return nil
	end
	local y, m, d = string.match(v, "(%d%d%d%d)-(%d%d)-(%d%d)")
	if y then
		return day({ year = tonumber(y), month = tonumber(m), day = tonumber(d) })
	end
	if not relative then
		return nil
	end
	local now = os.date("*t")
	local s = string.lower(v)
	if s == "today" then
		return day(now)
	elseif s == "yesterday" then
		return day(now) - 1
	elseif s == "tomorrow" then
		return day(now) + 1
	elseif s == "start_of_week" then
		return day(now) - ((now.wday + 5) % 7)
	elseif s == "start_of_month" then
		return day({ year = now.year, month = now.month, day = 1 })
	elseif s == "start_of_year" then
		return day({ year = now.year, month = 1, day = 1 })
	end
	local sign, n, unit = string.match(s, "^([+-])(%d+)([dwmy])$")
	if not sign then
		error("not a date: " .. v, 0)
	end
	n = tonumber(n) * (sign == "-" and -1 or 1)
	if unit == "d" then
		return day(now) + n
	elseif unit == "w" then
		return day(now) + 7 * n
	elseif unit == "m" then
		local months = now.year * 12 + (now.month - 1) + n
		return day({ year = months // 12, month = months % 12 + 1, day = math.min(now.day, 28) })
	else
		return day({ year = now.year + n, month = now.month, day = now.day })
	end
end

local ops = {
	eq = function(v, x)
		return eq(v, x)
	end,
	ne = function(v, x)
		return not eq(v, x)
	end,
	gt = function(v, x)
		local c = cmp(v, x)
		return c ~= nil and c > 0
	end,
	gte = function(v, x)
		local c = cmp(v, x)
		return c ~= nil and c >= 0
	end,
	lt = function(v, x)
		local c = cmp(v, x)
		return c ~= nil and c < 0
	end,
	lte = function(v, x)
		local c = cmp(v, x)
		return c ~= nil and c <= 0
	end,
	any = function(v, xs)
		for _, x in ipairs(xs) do
			if eq(v, x) then
				return true
			end
		end
		return false
	end,
	has = function(v, x)
		return has(v, x)
	end,
	exists = function(v, x)
		local e = v ~= nil and v ~= ""
		return e == x
	end,
	after = function(v, x)
		local a, b = date(v), date(x, true)
		return a ~= nil and a > b
	end,
	before = function(v, x)
		local a, b = date(v), date(x, true)
		return a ~= nil and a < b
	end,
	on = function(v, x)
		local a, b = date(v), date(x, true)
		return a ~= nil and a == b
	end,
	contains = function(v, x)
		return v ~= nil and string.find(string.lower(tostring(v)), string.lower(tostring(x)), 1, true) ~= nil
	end,
}

local function all_ops(t)
	local any_key = false
	for op in pairs(t) do
		any_key = true
		if not ops[op] then
			return false
		end
	end
	return any_key
end

local function test(item, cond, depth)
	depth = depth or 0
	if cond.__any then
		for _, c in ipairs(cond.__any) do
			if test(item, c, depth) then
				return true
			end
		end
		return false
	end
	if cond.__none then
		for _, c in ipairs(cond.__none) do
			if test(item, c, depth) then
				return false
			end
		end
		return true
	end
	for k, want in pairs(cond) do
		if k == "type" and type(want) == "string" then
			local found = false
			for _, t in ipairs(item.types) do
				if __is_a(t, want) then
					found = true
					break
				end
			end
			if not found then
				return false
			end
		elseif type(want) == "table" and not want.__ref then
			local v = get(item, k)
			if all_ops(want) then
				for op, x in pairs(want) do
					if not ops[op](v, x) then
						return false
					end
				end
			elseif type(v) == "number" or type(v) == "boolean" then
				for op in pairs(want) do
					if not ops[op] then
						error("unknown condition '" .. tostring(op) .. "' for " .. tostring(k), 0)
					end
				end
			else
				if depth >= 3 then
					error("path for " .. tostring(k) .. " is deeper than 3 refs", 0)
				end
				local target = follow(v)
				if not target or not test(target, want, depth + 1) then
					return false
				end
			end
		elseif not eq(get(item, k), want) then
			return false
		end
	end
	return true
end

function any(list)
	return { __any = list }
end

function none(list)
	return { __none = list }
end

function Query:where(cond)
	local out = {}
	for _, it in ipairs(self.items) do
		if test(it, cond) then
			out[#out + 1] = it
		end
	end
	return q(out)
end

function Query:filter(f)
	local out = {}
	for _, it in ipairs(self.items) do
		if f(it) then
			out[#out + 1] = it
		end
	end
	return q(out)
end

function Query:map(f)
	local out = {}
	for i, it in ipairs(self.items) do
		out[i] = f(it)
	end
	return out
end

function Query:sort(...)
	local keys = { ... }
	local out = table.clone(self.items)
	table.sort(out, function(a, b)
		for _, k in ipairs(keys) do
			local desc = string.sub(k, 1, 1) == "-"
			local key = desc and string.sub(k, 2) or k
			local va, vb = get(a, key), get(b, key)
			local c = cmp(va, vb)
			if c == nil then
				-- Missing values go last either way.
				if (va == nil) ~= (vb == nil) then
					return vb == nil
				end
			elseif c ~= 0 then
				if desc then
					return c > 0
				end
				return c < 0
			end
		end
		return false
	end)
	return q(out)
end

function Query:limit(n)
	local out = {}
	for i = 1, math.min(n, #self.items) do
		out[i] = self.items[i]
	end
	return q(out)
end

-- Calls `f` on each item (transformations: `objects("Book"):each(function(b) set(b, "read", true) end)`).
function Query:each(f)
	for _, it in ipairs(self.items) do
		f(it)
	end
	return self
end

function Query:count()
	return #self.items
end

function Query:first()
	return self.items[1]
end

function Query:collect()
	return self.items
end

local function numbers(self, key)
	local out = {}
	for _, it in ipairs(self.items) do
		local n = num(get(it, key))
		if n then
			out[#out + 1] = n
		end
	end
	return out
end

function Query:sum(key)
	local s = 0
	for _, n in ipairs(numbers(self, key)) do
		s += n
	end
	return s
end

function Query:avg(key)
	local ns = numbers(self, key)
	if #ns == 0 then
		return nil
	end
	return self:sum(key) / #ns
end

function Query:min(key)
	local ns = numbers(self, key)
	return #ns > 0 and math.min(table.unpack(ns)) or nil
end

function Query:max(key)
	local ns = numbers(self, key)
	return #ns > 0 and math.max(table.unpack(ns)) or nil
end

-- Groups in order of first appearance (Rust reorders enum groups by their values).
function Query:group(key)
	local groups, index = {}, {}
	for _, it in ipairs(self.items) do
		local v = get(it, key)
		if type(v) == "table" then
			v = v[1]
		end
		local k = v == nil and "" or tostring(v)
		if not index[k] then
			index[k] = #groups + 1
			groups[#groups + 1] = { key = k, items = {} }
		end
		local g = groups[index[k]]
		g.items[#g.items + 1] = it
	end
	return { __groups = groups, __group_key = key }
end

-- Graph traversal; the result has each item once, in order of first appearance.
local function expand(self, f)
	local out, seen = {}, {}
	for _, it in ipairs(self.items) do
		for _, x in ipairs(f(it)) do
			if not seen[x.__ref] then
				seen[x.__ref] = true
				out[#out + 1] = x
			end
		end
	end
	return q(out)
end

function Query:children()
	return expand(self, __children)
end

function Query:parent()
	return expand(self, __parent)
end

function Query:refs()
	return expand(self, __refs)
end

function Query:backlinks()
	return expand(self, __backlinks)
end

function Query:linking(target)
	if target == nil then
		return q({})
	end
	local set = __linking(target)
	local out = {}
	for _, it in ipairs(self.items) do
		if set[it.__ref] then
			out[#out + 1] = it
		end
	end
	return q(out)
end

function Query:tasks()
	local out = {}
	for _, it in ipairs(self.items) do
		if it.__task then
			out[#out + 1] = it
		end
	end
	return q(out)
end

-- Traversal methods directly on page/block items: `current:backlinks()`, `this:parent()`.
local Item = {}
function Item:children()
	return from(self):children()
end
function Item:parent()
	return from(self):parent()
end
function Item:refs()
	return from(self):refs()
end
function Item:backlinks()
	return from(self):backlinks()
end
__item_mt = { __index = Item }

-- An item (like `this`), a list of items or a query → a query.
function from(x)
	if x == nil then
		return q({})
	end
	if x.__query then
		return x
	end
	if x.__ref then
		return q({ x })
	end
	return q(x)
end

-- A page by name, as an item (nil if there is none).
function page(name)
	return __page(name)
end

function objects(t, opts)
	return q(__objects(t, opts ~= nil and opts.exact == true))
end

function pages()
	return q(__pages())
end

function blocks()
	return q(__blocks())
end

function tasks()
	return q(__tasks())
end

function search(text)
	return q(__search(text))
end
