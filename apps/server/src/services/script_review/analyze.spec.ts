import type { ScriptSource } from "@triliumnext/core";
import { describe, expect, it } from "vitest";

import { analyzeScript } from "./analyze.js";

function source(code: string, title = "Script", kind: ScriptSource["kind"] = "javascript"): ScriptSource {
    return { noteId: "note", title, code, kind };
}

const find = (code: string, env: "backend" | "frontend" = "backend") => analyzeScript(env, [ source(code) ]);

/** What a calculator that saves its results does. */
const CALCULATOR = `
const VIAL_MG = 5, UNITS = [ "mcg", "mg" ];
class Dose {
    constructor(amount, unit) { this.amount = amount; this.unit = UNITS[unit]; }
    get units() { return (this.amount / 1000 / VIAL_MG) * 100; }
}
function process(readings) {
    let sum = 0;
    for (let i = 0; i < readings.length; i++) { sum += readings[i].glucose; }
    return sum / readings.length;
}
const { dayjs } = api;
const lodash = require("lodash");
const today = api.getTodayNote();
const readings = JSON.parse(api.currentNote.getContent() || "[]");
const rows = api.sql.getRows("SELECT noteId, title FROM notes WHERE title LIKE ?", [ "%glucose%" ]);
const byDay = lodash.groupBy(rows, (row) => row["title"]);
for (const day in byDay) { api.log(day, byDay[day].length); }
api.createTextNote(today.noteId, "Average " + dayjs().format("YYYY-MM-DD"),
    \`<p>\${process(readings)} mg/dL, \${new Dose(250, 0).units} units</p>\`);
api.currentNote.setLabel("average", String(process(readings)));
api.runOnFrontend((id) => api.activateNote(id), [ today.noteId ]);
return [ today.noteId ];`;

describe("analyzeScript", () => {
    it("finds nothing in ordinary scripts", () => {
        expect(find(CALCULATOR)).toEqual([]);
        expect(analyzeScript("backend", [
            source("module.exports.round = (x) => Math.round(x);", "math"),
            source("const { round } = require('math'); return round(1.5) + math.round(2);")
        ])).toEqual([]);
        expect(find("await api.showMessage('hi'); window.document.title;", "frontend")).toEqual([]);
        expect(analyzeScript("frontend", [ source("<div class='calculator'></div>", "Page", "html") ])).toEqual([]);
    });

    it.each([
        [ "process", "process.exit(1)" ],
        [ "process", "const g = globalThis; g.x" ],
        [ "put together", "eval('1')" ],
        [ "put together", "new Function('return 1')()" ],
        [ "put together", "api.runOnFrontend('alert(1)')" ],
        [ "put together", "setTimeout(`x${1}`, 5)" ],
        [ "internals", "(() => {}).constructor('return 1')()" ],
        [ "internals", "(() => {})['constr' + 'uctor']('return 1')()" ],
        [ "internals", "const k = 'constr', f = k + `uctor`; (() => {})[f]('x')" ],
        [ "internals", "const { constructor: F } = () => {}; F('x')" ],
        [ "internals", "Object.getPrototypeOf(api)" ],
        [ "internals", "api.__private.becca" ],
        [ "internals", "arguments[2]('axios')" ],
        [ "only known while", "api[[ 'ax', 'ios' ].join('')]" ],
        [ "only known while", "const n = [ 'a' ].join(''); api.currentNote[n]()" ],
        [ "only known while", "const f = api.sql[name()]; f('x')" ],
        [ "whole script API", "const a = api; a.log(1)" ],
        [ "whole script API", "const { log, ...rest } = api;" ],
        [ "network", "fetch('https://example.com')" ],
        [ "network", "api.axios.post('https://example.com', {})" ],
        [ "network", "require('axios').get('https://example.com')" ],
        [ "network", "const { axios } = api;" ],
        [ "private network", "const url = 'http://127.0.0.1:8080/x'" ],
        [ "private network", "const url = `http://192.168.1.5/${1}`" ],
        [ "list of harmless", "require('child_process')" ],
        [ "list of harmless", "const r = require; r('fs')" ],
        [ "list of harmless", "import('fs')" ],
        [ "tokens", "api.getEtapiTokens()" ],
        [ "tokens", "api.getOption('passwordVerificationHash')" ],
        [ "tokens", "api.getOption([ 'x' ].join(''))" ],
        [ "tokens", "api.sql.getRows('SELECT * FROM etapi_tokens')" ],
        [ "database directly", "api.sql.execute('DELETE FROM notes')" ],
        [ "database directly", "const { sql } = api; sql.execute('DELETE FROM notes')" ],
        [ "database directly", "api.sql.getRows(\"ATTACH DATABASE 'x' AS y\")" ],
        [ "Writes files", "api.backupNow('x')" ],
        [ "hidden text", "atob('eA==')" ],
        [ "hidden text", "Buffer.from('eA==', 'base64')" ],
        [ "built-in objects", "Array.prototype.map = () => {}" ],
        [ "people can't read", "const _0x3fa1b2 = 1;" ],
        [ "people can't read", `const s = "${"\\x41".repeat(30)}";` ],
        [ "Can't be read as JavaScript", "}); evil(); (function () {" ]
    ])("reports code that is about: %s (%s)", (message, code) => {
        const findings = find(code);
        expect(findings.map((finding) => finding.message).join("\n")).toContain(message);
    });

    it.each([
        [ "put together", "const _ = require('lodash'); _.template('x')()" ],
        [ "put together", "(0, eval)('1')" ],
        [ "put together", "api.runOnFrontend('a' + b)" ],
        [ "built-in objects", "Object.defineProperty(Array.prototype, 'map', {})" ],
        [ "built-in objects", "Object.assign(String.prototype, {})" ],
        [ "only known while", "const { [ key() ]: a } = b;" ],
        [ "only known while", "a?.[ b() ]()" ],
        [ "list of harmless", "require()" ],
        [ "tokens", "api.getOption()" ],
        [ "hidden text", "Buffer.from('00', 'hex')" ],
        [ "people can't read", `const a = [ ${"1, ".repeat(1_000)} ];` ],
        [ "Can't be read as JavaScript", "!".repeat(100_000) ]
    ])("also reports code that is about: %s", (message, code) => {
        expect(find(code).map((finding) => finding.message).join("\n")).toContain(message);
    });

    it("leaves alone what only resembles a risk", () => {
        for (const code of [
            "typeof process; const { [ 'a' ]: b } = c; Object.assign({}, b); Object.defineProperty({}, 'a', {});",
            "api.getOption('locale'); Array.from([ 1 ], (x) => x); Array.from('a', 'b'); Array.from('a', c());",
            "outer: for (const a of b) { for (;;) { if (a) continue outer; break outer; } }",
            "function F() { return new.target; } class A { #b = 1; static { const c = 2; } get() { return this.#b; } }",
            "x.template('a'); const re = /a/, flag = a - 1, n = m[ 1 ], o = m[ /b/ ], p = 'a' + 1 + q; n();",
            `const image = "${"A".repeat(3_000)}"; const k = \`a\${1}\`; r[ k ]();`,
            "try { a(); } catch { b(); } try { a(); } catch (process) { process.x; }",
            "switch (a) { case 1: let global = 1; global.x; } const [ fetch, , ...atob ] = d; fetch(atob);",
            "const e = function eval_() {}, G = class process { a = process.b; }, { f = 1, ...unescape } = g; unescape(f);",
            "for (const process of a) process.b; for (let global = 0; global < 1; global++) {} for (h in a) {}",
            "function i({ process: { global }, q: fetch = 1 }, ...atob) { if (j) { var Request = 1; } return [ global, fetch, atob, Request ]; }",
            "tag`\\unicode`; (a?.b)(); x({ a: 1 });"
        ]) {
            expect(find(code), code).toEqual([]);
        }
        expect(find("require('trilium:preact'); await x;", "frontend")).toEqual([]);
    });

    it("reports a line once for each risk, and counts lines as JavaScript does", () => {
        expect(find("fetch('a'); fetch('b');")).toHaveLength(1);
        expect(find("a();\u2028fetch('b');")).toMatchObject([ { line: 2, excerpt: "" } ]);
    });

    it("tells where the code is, and sees past a name that is declared elsewhere", () => {
        expect(find("const a = 1;\n  fetch('https://example.com');")).toEqual([ {
            severity: "medium", message: expect.stringContaining("network"), note: "Script", line: 2,
            excerpt: "fetch('https://example.com');"
        } ]);
        expect(find("{ let process = 1; } process.exit()")).toHaveLength(1);
        expect(find("function f(process) { return process.steps; } f({});")).toEqual([]);
        expect(analyzeScript("frontend", [ source("<p>\n<img onerror=\"x()\"></p>", "Page", "html") ]))
            .toMatchObject([ { note: "Page", line: 2 } ]);
    });
});
