local h = require("harness")
local document = require("document")
local render = require("render")

return {
    cases = {
        {
            name = "a task body is written to a stable file outside a book directory",
            run = function()
                local directory = os.tmpname() .. "-pi"
                local lines = render.task_document(h.snapshot().tasks.tasks[1], 80)
                local path, problem = document.write(lines, "abcd234567", directory)
                h.truthy(path, "write failed: " .. tostring(problem))
                local again = document.write(lines, "abcd234567", directory)
                h.eq(path, again)
                h.eq(path:find("%.sdr", 1, true), nil)
                local file = io.open(path, "r")
                h.truthy(file, "document missing")
                local contents = file:read("*a")
                file:close()
                h.contains({ contents }, "Body")
                h.contains({ contents }, "bold")
                h.not_contains({ contents }, "**")
                os.remove(path)
                os.remove(directory)
            end,
        },
        {
            name = "the rendered body is handed to the reader",
            run = function()
                local directory = os.tmpname() .. "-pi"
                local path = document.write({ "line" }, "t1", directory)
                local calls = {}
                local ui = {
                    switchDocument = function(_, target)
                        calls[#calls + 1] = target
                        return true
                    end,
                }
                h.truthy(document.open(ui, path))
                h.eq(calls[1], path)
                os.remove(path)
                os.remove(directory)
            end,
        },
    },
}
