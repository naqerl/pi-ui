local chart = {}

chart.PANEL_WIDTH = 1860

local function floor(value)
    return math.floor(value)
end

local function point_count(points)
    local count = 0
    for key in pairs(points) do
        if type(key) == "number" and key > count and key == math.floor(key) then
            count = key
        end
    end
    return count
end

local function series_of(view)
    local series = {}
    if type(view) ~= "table" then
        return series
    end
    if type(view.series) == "table" and #view.series > 0 then
        for _, item in ipairs(view.series) do
            if type(item) == "table" then
                series[#series + 1] = {
                    key = item.key,
                    label = item.label,
                    points = type(item.points) == "table" and item.points or {},
                }
            end
        end
        return series
    end
    if type(view.points) == "table" then
        series[1] = { key = "value", points = view.points }
    end
    return series
end

function chart.series(view)
    return series_of(view)
end

function chart.format_number(value)
    local number = tonumber(value)
    if number == nil then
        return ""
    end
    if number == math.floor(number) then
        return tostring(floor(number))
    end
    return string.format("%.1f", number)
end

local function bounds(series)
    local minimum
    local maximum
    for _, item in ipairs(series) do
        local count = point_count(item.points)
        for index = 1, count do
            local number = tonumber(item.points[index])
            if number ~= nil then
                if minimum == nil or number < minimum then
                    minimum = number
                end
                if maximum == nil or number > maximum then
                    maximum = number
                end
            end
        end
    end
    return minimum, maximum
end

local function point_y(value, minimum, maximum, height)
    if maximum == minimum then
        return floor((height - 1) / 2)
    end
    return floor((maximum - value) * (height - 1) / (maximum - minimum) + 0.5)
end

local function add_line(rects, x0, y0, x1, y1)
    local dx = math.abs(x1 - x0)
    local sx = x0 < x1 and 1 or -1
    local dy = -math.abs(y1 - y0)
    local sy = y0 < y1 and 1 or -1
    local error_term = dx + dy
    while true do
        local previous = rects[#rects]
        if previous == nil or previous.x ~= x0 or previous.y ~= y0 then
            rects[#rects + 1] = { x = x0, y = y0, w = 1, h = 1 }
        end
        if x0 == x1 and y0 == y1 then
            return
        end
        local doubled = 2 * error_term
        if doubled >= dy then
            error_term = error_term + dy
            x0 = x0 + sx
        end
        if doubled <= dx then
            error_term = error_term + dx
            y0 = y0 + sy
        end
    end
end

function chart.rects(view, width, height)
    local series = series_of(view)
    local minimum, maximum = bounds(series)
    if minimum == nil then
        return {}
    end
    width = floor(tonumber(width) or chart.PANEL_WIDTH)
    height = floor(tonumber(height) or 80)
    if width < 2 then
        width = 2
    end
    if height < 2 then
        height = 2
    end
    local rects = {}
    for _, item in ipairs(series) do
        local count = point_count(item.points)
        local previous_x
        local previous_y
        for index = 1, count do
            local number = tonumber(item.points[index])
            if number ~= nil then
                local x
                if count == 1 then
                    x = floor((width - 1) / 2)
                else
                    x = floor((index - 1) * (width - 1) / (count - 1))
                end
                local y = point_y(number, minimum, maximum, height)
                if previous_x == nil then
                    rects[#rects + 1] = { x = x, y = y, w = 1, h = 1 }
                else
                    add_line(rects, previous_x, previous_y, x, y)
                end
                previous_x = x
                previous_y = y
            else
                previous_x = nil
                previous_y = nil
            end
        end
    end
    return rects
end

function chart.ticks(view, height)
    local series = series_of(view)
    local minimum, maximum = bounds(series)
    if minimum == nil then
        return { y = {}, x = {} }
    end
    height = floor(tonumber(height) or 80)
    if height < 2 then
        height = 2
    end
    local ticks = {
        y = {
            { text = chart.format_number(maximum), y = 0 },
            { text = chart.format_number(minimum), y = height - 1 },
        },
        x = {},
    }
    local labels = type(view.labels) == "table" and view.labels or {}
    for index, label in ipairs(labels) do
        local count = #labels
        local x = count <= 1 and floor((chart.PANEL_WIDTH - 1) / 2)
            or floor((index - 1) * (chart.PANEL_WIDTH - 1) / (count - 1))
        ticks.x[#ticks.x + 1] = { text = tostring(label), x = x }
    end
    return ticks
end

function chart.new_blitbuffer(width, height)
    local loaded, module = pcall(require, "ffi/blitbuffer")
    if not loaded or type(module) ~= "table" or type(module.new) ~= "function" then
        return nil
    end
    return module.new(floor(width), floor(height), module.TYPE_BB1 or 1)
end

function chart.payload_bytes(buffer)
    if type(buffer) ~= "table" then
        return 0
    end
    local size = tonumber(buffer.size) or tonumber(buffer.byte_size)
    if size ~= nil then
        return size
    end
    local width = tonumber(buffer.w) or tonumber(buffer.width) or 0
    local height = tonumber(buffer.h) or tonumber(buffer.height) or 0
    local stride = tonumber(buffer.stride) or floor((width + 7) / 8)
    return stride * height
end

function chart.paint(view, options)
    local settings = options or {}
    local width = floor(tonumber(settings.width) or chart.PANEL_WIDTH)
    local height = floor(tonumber(settings.height) or 80)
    local buffer = settings.blitbuffer
    if buffer == nil then
        buffer = chart.new_blitbuffer(width, height)
    end
    local rects = chart.rects(view, width, height)
    if buffer ~= nil then
        for _, rect in ipairs(rects) do
            buffer:paintRect(rect.x, rect.y, rect.w, rect.h, 0)
        end
    end
    return buffer, rects
end

return chart
