local h = require("harness")
local render = require("render")

return {
    cases = {
        {
            name = "markdown reduces headings, bold, lists, code, tables and links",
            run = function()
                local lines = render.markdown(
                    "# Title\n\nA **bold** and *italic* [link](http://example.test)\n\n"
                        .. "- one\n- two\n\n```lua\n# comment\necho a | b\n**bold code**\n"
                        .. "print(1)\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |",
                    80
                )
                h.contains(lines, "Title")
                h.contains(lines, "bold")
                h.contains(lines, "italic")
                h.contains(lines, "link")
                h.contains(lines, "one")
                h.contains(lines, "two")
                h.contains(lines, "print(1)")
                h.contains(lines, "comment")
                h.contains(lines, "echo a b")
                h.contains(lines, "bold code")
                h.no_markdown_markers(lines)
            end,
        },
        {
            name = "transcript shortens a task id and exposes the ref",
            run = function()
                local lines = render.transcript(h.snapshot(), 80)
                h.contains(lines, "look at task abcd")
                h.contains(lines, "tool bash")
                h.contains(lines, "abcd")
                h.eq(lines.refs[1], "abcd234567")
                h.no_markdown_markers(lines)
            end,
        },
        {
            name = "a literal four character id opens its task in chat and plan chat",
            run = function()
                local snapshot = h.snapshot()
                snapshot.messages[2].text = "see abcd only"
                local lines = render.transcript(snapshot, 80)
                h.contains(lines.refs, "abcd234567")
                local plan = {
                    run = "idle",
                    messages = {
                        { id = "p1", role = "assistant", text = "see abcd only", order = 1 },
                    },
                    activity = {},
                }
                local plan_lines = render.plan_chat(plan, 80, { "abcd234567" })
                h.contains(plan_lines.refs, "abcd234567")
            end,
        },
        {
            name = "fenced code contributes no raw markers to a task document",
            run = function()
                local task = h.snapshot().tasks.tasks[1]
                task.body = "A body\n\n```sh\n# comment\necho a | b\n**bold**\n```\n"
                local lines = render.task_document(task, 80)
                h.contains(lines, "comment")
                h.contains(lines, "echo a b")
                h.no_markdown_markers(lines)
            end,
        },
        {
            name = "all six widget views render lines",
            run = function()
                local views = {
                    { kind = "stat", value = "3", label = "open", delta = "+1", progress = 40 },
                    { kind = "list", items = { { label = "one", value = "1" } } },
                    { kind = "table", columns = { "Name", "Value" }, rows = { { "a", "1" } } },
                    {
                        kind = "status",
                        items = { { label = "server", state = "ok", detail = "4 tools" } },
                    },
                    { kind = "markdown", text = "# Head\n\nA **bold** line" },
                    {
                        kind = "sparkline",
                        value = "5",
                        series = { { key = "a", label = "A", points = { 1, 2, 3 } } },
                    },
                }
                for _, view in ipairs(views) do
                    local lines = render.widget(view)
                    h.truthy(#lines > 0, "widget " .. tostring(view.kind) .. " is blank")
                end
                h.no_markdown_markers(render.widget(views[5]))
            end,
        },
        {
            name = "a broken widget shows its error beside the other cards",
            run = function()
                local rendered = render.dashboard(h.dashboard(), 80)
                h.contains(rendered.lines, "error: missing items")
                h.contains(rendered.lines, "Open tasks")
                h.contains(rendered.lines, "Throughput")
                h.eq(#rendered.plots, 1)
            end,
        },
        {
            name = "builtin widgets render the resolved view the server sends",
            run = function()
                local data = h.dashboard()
                local by_id = {}
                for _, widget in ipairs(data.widgets) do
                    by_id[widget.id] = widget
                end
                local host = render.widget(render.dashboard_view(by_id["host-usage"], data))
                h.contains(host, "1")
                local session = render.widget(render.dashboard_view(by_id.session, data))
                h.contains(session, "test-model")
                local bots = render.widget(render.dashboard_view(by_id.bots, data))
                h.contains(bots, "hunter")
                local missing = render.widget(render.dashboard_view(by_id["missing-source"], data))
                h.contains(missing, "error: source tokens is not in the dashboard payload")
                local rendered = render.dashboard(data, 80)
                h.contains(rendered.lines, "host usage")
                h.contains(rendered.lines, "test-model")
                h.contains(rendered.lines, "hunter")
            end,
        },
        {
            name = "a payload without a resolved view prints the widget error line",
            run = function()
                local widget = { id = "gap", title = "Gap", kind = "stat" }
                local no_value = render.widget(render.dashboard_view(widget, { values = {} }))
                h.eq(no_value[1], "error: no value in the dashboard payload")
                local no_view = render.widget(
                    render.dashboard_view(widget, { values = { gap = {} } })
                )
                h.eq(no_view[1], "error: no resolved view in the dashboard payload")
            end,
        },
        {
            name = "a sentinel run error and null values still render lines",
            run = function()
                local snapshot = h.snapshot()
                snapshot.runError = h.json.null
                local home = render.home(snapshot)
                h.contains(home, "run: running")
                h.not_contains(home, "error:")
                local transcript = render.transcript(snapshot, 80)
                h.truthy(#transcript > 0, "transcript is blank")
                local data = h.dashboard()
                data.values = h.json.null
                local rendered = render.dashboard(data, 80)
                h.contains(rendered.lines, "no value in the dashboard payload")
                h.truthy(#rendered.lines > 1, "dashboard is blank")
            end,
        },
        {
            name = "a sentinel widget view shows the no resolved view line",
            run = function()
                local data = h.dashboard()
                data.values = {
                    count = { error = h.json.null, view = h.json.null },
                }
                local view = render.dashboard_view({ id = "count" }, data)
                local lines = render.widget(view)
                h.eq(lines[1], "error: no resolved view in the dashboard payload")
            end,
        },
        {
            name = "a sparkline null slot is skipped without losing the last value",
            run = function()
                local data = h.dashboard()
                data.values.trend.view.series[1].points = { 1, h.json.null, 3 }
                local rendered = render.dashboard(data, 80)
                h.contains(rendered.lines, "Throughput: 3")
                h.not_contains(rendered.lines, "function")
            end,
        },
        {
            name = "home groups open tasks by project and names the run",
            run = function()
                local lines = render.home(h.snapshot())
                h.contains(lines, "run: running")
                h.contains(lines, "pi-ui")
                h.contains(lines, "abcd")
                h.not_contains(lines, "Other task")
            end,
        },
        {
            name = "task card renders the body and questions without raw markdown",
            run = function()
                local task = h.snapshot().tasks.tasks[1]
                local lines = render.task_card(task, 80)
                h.contains(lines, "Fix the thing")
                h.contains(lines, "questions s1")
                h.contains(lines, "Alpha")
                h.no_markdown_markers(lines)
            end,
        },
        {
            name = "task document carries no raw markdown markers",
            run = function()
                local lines = render.task_document(h.snapshot().tasks.tasks[1], 80)
                h.contains(lines, "Body")
                h.contains(lines, "bold")
                h.no_markdown_markers(lines)
            end,
        },
    },
}
