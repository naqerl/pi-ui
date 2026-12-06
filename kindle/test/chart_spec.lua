local h = require("harness")
local chart = require("chart")

return {
    cases = {
        {
            name = "the plot buffer is one bit deep",
            run = function()
                local buffer = chart.new_blitbuffer(10, 10)
                h.truthy(buffer, "no buffer was created")
                h.eq(buffer.bb_type, 1)
            end,
        },
        {
            name = "a rising series paints the exact diagonal rects",
            run = function()
                local rects = chart.rects({ points = { 0, 10 } }, 10, 10)
                h.eq(#rects, 10)
                for index = 1, 10 do
                    h.eq(rects[index].x, index - 1)
                    h.eq(rects[index].y, 10 - index)
                    h.eq(rects[index].w, 1)
                    h.eq(rects[index].h, 1)
                end
            end,
        },
        {
            name = "a flat series paints one row at the middle",
            run = function()
                local rects = chart.rects({ points = { 5, 5, 5 } }, 9, 5)
                h.eq(#rects, 9)
                for index = 1, 9 do
                    h.eq(rects[index].x, index - 1)
                    h.eq(rects[index].y, 2)
                end
            end,
        },
        {
            name = "a single point paints one centred pixel",
            run = function()
                local rects = chart.rects({ points = { 5 } }, 10, 10)
                h.eq(#rects, 1)
                h.eq(rects[1].x, 4)
                h.eq(rects[1].y, 4)
            end,
        },
        {
            name = "a null slot keeps the x positions of all three slots",
            run = function()
                local gap = chart.rects({ points = { 1, h.json.null, 3 } }, 9, 5)
                local xs = {}
                for _, rect in ipairs(gap) do
                    xs[rect.x] = true
                end
                h.truthy(xs[0], "the first slot is missing")
                h.truthy(xs[8], "the third slot is missing")
                local trailing = chart.rects({ points = { 1, 2, h.json.null } }, 9, 5)
                h.eq(trailing[#trailing].x, 4)
            end,
        },
        {
            name = "paint draws the rects into a one bit buffer",
            run = function()
                local buffered = {
                    rects = {},
                    paintRect = function(self, x, y, width, height, color)
                        self.rects[#self.rects + 1] =
                            { x = x, y = y, w = width, h = height, color = color }
                    end,
                }
                local _, rects = chart.paint({ points = { 0, 10 } }, {
                    blitbuffer = buffered,
                    width = 10,
                    height = 10,
                })
                h.eq(#buffered.rects, #rects)
                h.eq(buffered.rects[1].color, 0)
            end,
        },
        {
            name = "a changed second chart is covered by the partial region",
            run = function()
                local server = h.active_server
                local dashboard = h.dashboard()
                dashboard.widgets[#dashboard.widgets + 1] =
                    { id = "trend2", title = "Second", kind = "sparkline" }
                dashboard.layout.sections[1].widgets[#dashboard.layout.sections[1].widgets + 1] =
                    { id = "trend2" }
                dashboard.values.trend2 = {
                    view = {
                        kind = "sparkline",
                        value = "3",
                        series = { { key = "second", points = { 1, 2, 3 } } },
                    },
                }
                server:route("GET", "/api/dashboard", { data = dashboard })
                local controller = h.controller(server, { viewport_height = 800, chart_height = 40 })
                controller:open("stats")
                h.eq(#controller.charts, 2)
                dashboard.values.trend2.view.series[1].points = { 2, 1, 3 }
                controller:refresh()
                h.eq(#controller.charts, 3)
                local region = controller.dirty[#controller.dirty].region
                h.truthy(region.y <= 720, "the region starts below the chart band")
                h.truthy(region.y + region.h >= 800, "the region ends before the second chart")
            end,
        },
        {
            name = "a chart height change repaints the existing plot",
            run = function()
                local server = h.active_server
                server:route("GET", "/api/dashboard", { data = h.dashboard() })
                local controller = h.controller(server)
                controller:open("stats")
                h.eq(#controller.charts, 1)
                controller.chart_height = 60
                controller:refresh()
                h.eq(#controller.charts, 2)
                h.eq(controller.charts[2].options.height, 60)
            end,
        },
        {
            name = "changed intermediate points repaint even when the last point is the same",
            run = function()
                local server = h.active_server
                local dashboard = h.dashboard()
                server:route("GET", "/api/dashboard", { data = dashboard })
                local controller = h.controller(server, { width = 80, line_height = 20 })
                controller:open("stats")
                h.eq(#controller.charts, 1)
                dashboard.values.trend.view.series[1].points = { 1, 2, 3, 5 }
                controller:refresh()
                h.eq(#controller.charts, 2)
                h.eq(#controller.dirty, 2)
                local region = controller.dirty[2].region
                for _, key in ipairs({ "x", "y", "w", "h" }) do
                    h.eq(type(region[key]), "number", "region " .. key)
                end
                h.truthy(region.h >= 40, "the chart band is missing from the region")
            end,
        },
        {
            name = "an unchanged series is not painted a second time",
            run = function()
                local server = h.active_server
                local dashboard = h.dashboard()
                server:route("GET", "/api/dashboard", { data = dashboard })
                local controller = h.controller(server)
                controller:open("stats")
                h.eq(#controller.charts, 1)
                h.eq(#controller.dirty, 1)
                controller:refresh()
                h.eq(#controller.charts, 1)
                h.eq(#controller.dirty, 1)
                controller:open("stats")
                h.eq(#controller.charts, 1)
                dashboard.values.trend.view.value = "9"
                dashboard.values.trend.view.label = "Renamed"
                controller:refresh()
                h.eq(#controller.charts, 1)
                h.eq(#controller.dirty, 3)
                controller:close()
                h.eq(#controller.timers, 0)
                controller:open("stats")
                h.eq(#controller.charts, 1)
                h.eq(#controller.dirty, 4)
                dashboard.values.trend.view.series[1].points = { 5, 6, 7, 8 }
                controller:refresh()
                h.eq(#controller.charts, 2)
                h.eq(#controller.dirty, 5)
            end,
        },
    },
}
