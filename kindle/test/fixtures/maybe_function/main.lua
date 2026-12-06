local function reader()
    return "fixture"
end

if reader ~= nil then
    print(reader.name)
end
