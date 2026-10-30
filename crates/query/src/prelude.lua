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
Query.__iter = function(self)
	return next, self.items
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

local function eq(a, b)
	if type(a) == "table" then
		for _, x in ipairs(a) do
			if eq(x, b) then
				return true
			end
		end
		return false
	end
	local na, nb = num(a), num(b)
	if na and nb then
		return na == nb
	end
	if type(b) == "boolean" then
		return (str(a) == "true") == b
	end
	return a ~= nil and str(a) == str(b)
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

local function get(item, key)
	if key == "type" then
		return item.types
	end
	return item[key]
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
	contains = function(v, x)
		return v ~= nil and string.find(string.lower(tostring(v)), string.lower(tostring(x)), 1, true) ~= nil
	end,
}

local function test(item, cond)
	if cond.__any then
		for _, c in ipairs(cond.__any) do
			if test(item, c) then
				return true
			end
		end
		return false
	end
	if cond.__none then
		for _, c in ipairs(cond.__none) do
			if test(item, c) then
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
		elseif type(want) == "table" then
			local v = get(item, k)
			for op, x in pairs(want) do
				local f = ops[op]
				if not f then
					error("unknown condition '" .. tostring(op) .. "' for " .. tostring(k), 0)
				end
				if not f(v, x) then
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
