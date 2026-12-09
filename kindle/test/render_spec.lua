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
                local tasks = render.task_rows(snapshot, 60)
                h.contains(tasks.lines, "pi-ui")
                h.not_contains(tasks.lines, "error:")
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
            name = "a task row is exactly its status and title with no ledger facts",
            run = function()
                local rendered = render.task_rows(h.snapshot(), 40)
                h.eq(rendered.rows[1].line, "Open  Fix the thing")
                for _, line in ipairs(rendered.lines) do
                    h.truthy(line:match("%w%w%w%d") == nil, "an id reached the list")
                    h.truthy(line:match("%d%d%d%d%-%d%d%-%d%d") == nil, "a date reached the list")
                    h.truthy(line:find("$", 1, true) == nil, "a cost reached the list")
                end
            end,
        },
        {
            name = "groups open tasks by project and finished work last",
            run = function()
                local snapshot = {
                    tasks = {
                        tasks = {
                            { id = "b1", title = "Beta two", status = "open", project = "beta" },
                            { id = "d1", title = "Done one", status = "done", project = "beta" },
                            { id = "a1", title = "Alpha one", status = "open", project = "Alpha" },
                            { id = "n1", title = "Loose one", status = "open" },
                            { id = "b2", title = "Beta three", status = "proposed",
                                project = "beta" },
                        },
                    },
                }
                local rendered = render.task_rows(snapshot, 60)
                local positions = {}
                for index, line in ipairs(rendered.lines) do
                    positions[line] = index
                end
                h.truthy(positions.Alpha < positions.beta)
                h.truthy(positions.beta < positions["no project"])
                h.truthy(positions["no project"] < positions.Done)
                h.truthy(positions["Open  Beta two"] < positions["Proposed  Beta three"])
                h.eq(rendered.rows[#rendered.rows].status, "Done")
            end,
        },
        {
            name = "every status word follows the ledger",
            run = function()
                local snapshot = {
                    tasks = {
                        tasks = {
                            { id = "one", title = "One", status = "open", project = "p" },
                            { id = "two", title = "Two", status = "working", project = "p" },
                            { id = "three", title = "Three", status = "open", project = "p",
                                lastWorkedAt = "2025-01-01T00:00:00Z" },
                            { id = "four", title = "Four", status = "open", project = "p",
                                blockedBy = { "one" } },
                            { id = "five", title = "Five", status = "open", project = "p",
                                planning = true },
                            { id = "six", title = "Six", status = "proposed", project = "p" },
                            { id = "seven", title = "Seven", status = "backlog", project = "p" },
                            { id = "eight", title = "Eight", status = "done", project = "p" },
                            { id = "nine", title = "Nine", status = "open", project = "p",
                                blockedBy = { "eight" } },
                            { id = "ten", title = "Ten", status = "open", project = "p",
                                lastWorkedAt = "2025-01-01T00:00:00Z",
                                releasedAt = "2025-01-02T00:00:00Z" },
                        },
                    },
                }
                local rows = render.task_rows(snapshot, 60).rows
                local words = {}
                for index, row in ipairs(rows) do
                    words[index] = row.status
                end
                h.eq(words[1], "Open")
                h.eq(words[2], "Working")
                h.eq(words[3], "Working")
                h.eq(words[4], "Blocked")
                h.eq(words[5], "Draft")
                h.eq(words[6], "Proposed")
                h.eq(words[7], "Backlog")
                h.eq(words[8], "Open")
                h.eq(words[9], "Open")
                h.eq(words[10], "Done")
                h.eq(rows[10].title, "Eight")
            end,
        },
        {
            name = "a 200 character title stays on one row and keeps its full text",
            run = function()
                local title = string.rep("word", 50)
                local snapshot = {
                    tasks = {
                        tasks = {
                            { id = "long", title = title, status = "open", project = "p" },
                        },
                    },
                }
                local rendered = render.task_rows(snapshot, 40)
                local row = rendered.rows[1]
                h.eq(#rendered.lines, 2)
                h.eq(row.title, title)
                h.eq(row.line, "Open  " .. row.text)
                h.eq(row.text:sub(-3), "…")
                local glyphs = 0
                for _ in row.text:gmatch("[%z\1-\127\194-\244][\128-\191]*") do
                    glyphs = glyphs + 1
                end
                h.eq(glyphs, 32)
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
