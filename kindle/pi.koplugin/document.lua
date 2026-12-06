local document = {}

document.DIR_NAME = "pi"

function document.safe_id(task_id)
    local value = tostring(task_id or "task")
    return (value:gsub("[^%w%-%._]", "_"))
end

function document.path(task_id, data_dir)
    local base = tostring(data_dir or ".")
    return base .. "/" .. document.DIR_NAME .. "/task-" .. document.safe_id(task_id) .. ".txt"
end

local function ensure_directory(path)
    local loaded, lfs = pcall(require, "lfs")
    if loaded and type(lfs) == "table" and type(lfs.mkdir) == "function" then
        lfs.mkdir(path)
    end
end

function document.write(lines, task_id, data_dir)
    local path = document.path(task_id, data_dir)
    local directory = path:match("^(.*)/[^/]+$")
    if directory ~= nil then
        ensure_directory(directory)
    end
    local file, open_error = io.open(path, "w")
    if file == nil then
        return nil, tostring(open_error or "Could not open the document")
    end
    local ok, write_error = pcall(function()
        file:write(table.concat(lines or {}, "\n"))
        file:write("\n")
    end)
    file:close()
    if not ok then
        return nil, tostring(write_error)
    end
    return path
end

function document.open(ui, path)
    if ui == nil then
        return false, "No reader is open"
    end
    if type(ui.switchDocument) == "function" then
        local ok, result = pcall(ui.switchDocument, ui, path)
        if ok and result ~= false then
            return true
        end
    end
    if type(ui.openFile) == "function" then
        local ok, result = pcall(ui.openFile, ui, path)
        if ok and result ~= false then
            return true
        end
    end
    return false, "This reader cannot open documents"
end

return document
