// Rules from src/setup/jsonEdit.ts that no test held until a mutation run planted breaks in them.
// The file edits agents' JSON configs as text: every byte the person wrote stays, and a file setup cannot
// edit safely is refused with a reason. docs/mutation.md lists the mutants each test kills.
import { describe, expect, it } from "vitest";
import { hasServers, readJsonConfig, removeServer, setServer, updateServer } from "../../src/setup/jsonEdit.js";

const entry = { command: "node", args: ["a", "b"], env: {} };
const set = (text: string): string => setServer(text, "mcpServers", "va", entry);

describe("reading a config", () => {
  it("treats a file of only spaces and line breaks as empty", () => {
    expect(readJsonConfig("  \n")).toEqual({});
  });

  it("names the line a parse error is on", () => {
    expect(readJsonConfig('{\n  "a": 1,\n  "b": \n}\n').problem).toBe("not valid JSON: ValueExpected on line 4");
  });

  it("refuses a file whose root is not an object", () => {
    expect(readJsonConfig("[1]")).toEqual({ problem: "not a JSON object" });
    expect(readJsonConfig('"text"')).toEqual({ problem: "not a JSON object" });
  });
});

describe("files setup refuses to edit", () => {
  it.each([
    ["not valid JSON", '{\n  "a": 1,\n  "b": \n}\n', "not valid JSON: ValueExpected on line 4"],
    ["the servers key twice", '{"mcpServers": {}, "mcpServers": {}}', 'has "mcpServers" more than once.'],
    ["servers that are not an object", '{"mcpServers": []}', 'has a "mcpServers" that is not an object.'],
    ["the server twice", '{"mcpServers": {"va": {}, "va": {}}}', 'has the "va" server more than once.'],
  ])("setServer, updateServer, and removeServer refuse %s", (_, text, message) => {
    expect(() => set(text)).toThrow(message);
    expect(() => updateServer(text, "mcpServers", "va", { command: "x" })).toThrow(message);
    expect(() => removeServer(text, "mcpServers", "va")).toThrow(message);
  });

  it("updateServer refuses a server that is missing or not an object, or a field it has twice", () => {
    expect(() => updateServer('{"mcpServers": {}}', "mcpServers", "va", { command: "x" })).toThrow('has no "va" server object to update.');
    expect(() => updateServer('{"mcpServers": {"va": 1}}', "mcpServers", "va", { command: "x" })).toThrow('has no "va" server object to update.');
    expect(() => updateServer('{"mcpServers": {"va": {"command": "a", "command": "b"}}}', "mcpServers", "va", { command: "x" })).toThrow('has "command" more than once in the "va" server.');
  });
});

describe("adding a server, laid out like the file", () => {
  it("writes a new file as two-space JSON ending in a line break", () => {
    expect(set("")).toBe('{\n  "mcpServers": {\n    "va": {\n      "command": "node",\n      "args": [\n        "a",\n        "b"\n      ],\n      "env": {}\n    }\n  }\n}\n');
  });

  it("keeps a one-line file on one line, compact or spaced as it is", () => {
    expect(set("{}")).toBe('{"mcpServers":{"va":{"command":"node","args":["a","b"],"env":{}}}}');
    expect(set("{ }")).toBe('{"mcpServers":{"va":{"command":"node","args":["a","b"],"env":{}}}}');
    expect(set('{"a":1}')).toBe('{"a":1,"mcpServers":{"va":{"command":"node","args":["a","b"],"env":{}}}}');
    expect(set('{ "a": 1 }')).toBe('{ "a": 1, "mcpServers": { "va": { "command": "node", "args": ["a", "b"], "env": {} } } }');
    expect(set('{ "a": 1, "mcpServers": {} }')).toBe('{ "a": 1, "mcpServers": {"va": { "command": "node", "args": ["a", "b"], "env": {} }} }');
  });

  it("opens up an empty servers object in a pretty file", () => {
    expect(set('{\n  "a": 1,\n  "mcpServers": {}\n}\n')).toBe(
      '{\n  "a": 1,\n  "mcpServers": {\n    "va": {\n      "command": "node",\n      "args": [\n        "a",\n        "b"\n      ],\n      "env": {}\n    }\n  }\n}\n',
    );
  });

  it("indents by two spaces in a file with line breaks but no indentation", () => {
    expect(set('{\n"a": 1\n}\n')).toBe('{\n"a": 1,\n"mcpServers": {\n  "va": {\n    "command": "node",\n    "args": [\n      "a",\n      "b"\n    ],\n    "env": {}\n  }\n}\n}\n');
  });

  it("puts the server below a comment inside an empty servers object, and opens up one that holds only a line break", () => {
    const opened = '{\n  "mcpServers": {\n    "va": {\n      "command": "node",\n      "args": [\n        "a",\n        "b"\n      ],\n      "env": {}\n    }\n  }\n}\n';
    expect(set('{\n  "mcpServers": {\n    // keep\n  }\n}\n')).toBe(opened.replace('{\n    "va"', '{\n    // keep\n    "va"'));
    expect(set('{\n  "mcpServers": {\n  }\n}\n')).toBe(opened);
  });
});

describe("removing a server", () => {
  it("removes the first of several servers on one line and nothing else", () => {
    expect(removeServer('{"mcpServers": {"va": {"command": "x"}, "other": {"command": "y"}}}', "mcpServers", "va")).toBe('{"mcpServers": {"other": {"command": "y"}}}');
  });

  it("returns the file unchanged when the server is not there", () => {
    const text = '{"mcpServers": {"other": {}}}';
    expect(removeServer(text, "mcpServers", "va")).toBe(text);
  });

  it("leaves an empty object elsewhere in the file as the person wrote it", () => {
    expect(removeServer('{\n  "mcpServers": {\n    // mine\n    "va": {"command": "x"}\n  },\n  "other": { }\n}\n', "mcpServers", "va")).toBe(
      '{\n  "mcpServers": {\n    // mine\n  },\n  "other": { }\n}\n',
    );
  });
});

describe("whether a config has a servers object", () => {
  it("is true only for a file with that key, and false for an empty or broken file", () => {
    expect(hasServers('{"mcpServers": {}}', "mcpServers")).toBe(true);
    expect(hasServers('{"x": 1}', "mcpServers")).toBe(false);
    expect(hasServers("", "mcpServers")).toBe(false);
    expect(hasServers("{", "mcpServers")).toBe(false);
  });
});
