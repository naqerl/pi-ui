local ScrollableContainer = require("ui/widget/container/scrollablecontainer")
local VerticalGroup = require("ui/widget/verticalgroup")
local HorizontalGroup = require("ui/widget/horizontalgroup")
local TextWidget = require("ui/widget/textwidget")
local Font = require("ui/font")
local Geom = require("ui/geometry")

local listview = {}

local function no_refresh(_mode, _region)
end

local function option(options, name, fallback)
    local value = options and options[name]
    if value == nil then
        return fallback
    end
    return value
end

function listview.build(rows, options)
    local settings = options or {}
    local font_size = option(settings, "font_size", 22)
    local face = settings.face or Font:getFace("cfont", font_size)
    local status_columns = tonumber(option(settings, "status_columns", 8)) or 8
    local title_width = option(settings, "title_width", option(settings, "width", 0))
    local group = VerticalGroup:new { align = "left" }
    for _, row in ipairs(rows or {}) do
        if row.group_start and row.group ~= nil then
            group[#group + 1] = TextWidget:new {
                text = tostring(row.group),
                face = face,
                max_width = option(settings, "width", title_width),
            }
        end
        local word = tostring(row.status or "")
        local padding = status_columns - #word
        if padding < 0 then
            padding = 0
        end
        local status = TextWidget:new {
            text = word .. string.rep(" ", padding),
            face = face,
        }
        local gap = TextWidget:new {
            text = "  ",
            face = face,
        }
        local title = TextWidget:new {
            text = tostring(row.text or row.title or ""),
            face = face,
            max_width = title_width,
            truncate_with_ellipsis = true,
        }
        local line = HorizontalGroup:new { status, gap, title }
        line.align = "left"
        group[#group + 1] = line
    end
    group.rows = rows or {}
    return group
end

local function display_lines(rows)
    local lines = {}
    for _, row in ipairs(rows or {}) do
        if row.group_start and row.group ~= nil then
            lines[#lines + 1] = { kind = "header", text = tostring(row.group) }
        end
        lines[#lines + 1] = { kind = "row", row = row }
    end
    return lines
end

local ListContainer = ScrollableContainer:extend {}

function ListContainer:init()
    self.rows = self.rows or {}
    self.row_height = tonumber(self.row_height) or tonumber(self.line_height) or 1
    if self.row_height < 1 then
        self.row_height = 1
    end
    self.viewport_height = tonumber(self.viewport_height) or self.row_height
    self.page_height = tonumber(self.page_height) or self.viewport_height
    self.width = tonumber(self.width) or 0
    self.list_top = tonumber(self.list_top) or 0
    self.offset = tonumber(self.offset) or 0
    self.dimen = self.dimen or Geom:new {
        x = 0,
        y = 0,
        w = self.width,
        h = self.viewport_height,
    }
    self.display = display_lines(self.rows)
    self.max_offset = math.max(0, #self.display * self.row_height - self.viewport_height)
    if self.offset > self.max_offset then
        self.offset = self.max_offset
    end
    self.tree = self.tree or self[1] or listview.build(self.rows, self)
    self[1] = self.tree
    self.refresh_dirty = self.refresh_dirty or self.refreshDirty or no_refresh
    if self._offset == nil then
        self._offset = { x = 0, y = self.offset }
    elseif type(self._offset) == "table" then
        self._offset.x = self._offset.x or 0
        self._offset.y = self.offset
    end
    if self._size == nil then
        self._size = { x = 0, y = 0, w = self.width, h = self.viewport_height }
    end
    if self._viewport == nil then
        self._viewport = { x = 0, y = self.list_top, w = self.width, h = self.viewport_height }
    end
    self._scroll_offset_x = 0
    self._scroll_offset_y = self.offset
    self._max_scroll_offset_x = 0
    self._max_scroll_offset_y = self.max_offset
    local parent_init = ScrollableContainer.init
    if type(parent_init) == "function" and parent_init ~= self.init then
        pcall(parent_init, self)
    end
end

function ListContainer:listRegion()
    return {
        x = 0,
        y = self.list_top,
        w = self.width,
        h = self.viewport_height,
        list = true,
    }
end

function ListContainer:_scrollBy(dx, dy)
    self.touch_row = nil
    local delta = tonumber(dy)
    if delta == nil then
        delta = tonumber(dx) or 0
    end
    if delta == 0 then
        return false
    end
    local steps = math.floor(math.abs(delta) / self.row_height + 0.5)
    if steps < 1 then
        steps = 1
    end
    local amount = steps * self.row_height
    if delta < 0 then
        amount = -amount
    end
    local previous = self.offset
    local next_offset = previous + amount
    if next_offset < 0 then
        next_offset = 0
    elseif next_offset > self.max_offset then
        next_offset = self.max_offset
    end
    if next_offset == previous then
        return false
    end
    self.offset = next_offset
    self._scroll_offset_y = next_offset
    self._max_scroll_offset_y = math.max(self._max_scroll_offset_y or 0, self.max_offset)
    if type(self._offset) == "table" then
        self._offset.y = next_offset
    else
        self._offset = next_offset
    end
    local page = self.page_height > 0 and self.page_height or self.viewport_height
    local crossed = page > 0 and math.floor(previous / page) ~= math.floor(next_offset / page)
    if crossed then
        self.refresh_dirty("full", nil)
    else
        self.refresh_dirty("ui", self:listRegion())
    end
    return true
end

function ListContainer:lineAt(position)
    if position == nil or tonumber(position.y) == nil then
        return nil
    end
    local relative = tonumber(position.y) - self.list_top + self.offset
    local index = math.floor(relative / self.row_height) + 1
    return self.display[index]
end

function ListContainer:onScrollableTouch(arg, ges)
    local position = type(ges) == "table" and ges.pos or nil
    self.touch_row = nil
    local line = self:lineAt(position)
    if line ~= nil and line.kind == "row" then
        self.touch_row = line.row
    end
    local parent_touch = ScrollableContainer.onScrollableTouch
    if type(parent_touch) == "function" and parent_touch ~= self.onScrollableTouch then
        return parent_touch(self, arg, ges)
    end
    return false
end

function ListContainer:onTap(_arg, ges)
    local position = type(ges) == "table" and ges.pos or nil
    local line = self:lineAt(position)
    local row = line and line.kind == "row" and line.row or self.touch_row
    self.touch_row = nil
    if line == nil then
        return false
    end
    if row ~= nil and self.on_row_tap ~= nil then
        self.on_row_tap(row)
    end
    return true
end

function listview.new_container(options)
    local settings = options or {}
    local tree = settings.tree or listview.build(settings.rows or {}, settings)
    settings.tree = tree
    settings[1] = tree
    return ListContainer:new(settings)
end

listview.ListContainer = ListContainer

return listview
