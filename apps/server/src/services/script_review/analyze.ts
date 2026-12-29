import type { ScriptSource } from "@triliumnext/core";
import { type Node, parse } from "acorn";

import type { ScriptFinding } from "../collaboration/hub_client.js";
import { collectScopeNames, isScope } from "./scope.js";

type Severity = ScriptFinding["severity"];
type Rule = [ severity: Severity, message: string ];
/** A node of the syntax tree, whose fields depend on its type. */
export type AstNode = Node & Record<string, unknown>;

const PROCESS: Rule = [ "high", "Reaches for the server process that runs Trilium, outside of the script API." ];
const DYNAMIC_CODE: Rule = [ "high", "Runs code that is put together while the script runs, which can't be checked." ];
const INTERNALS: Rule = [ "high", "Uses JavaScript internals that can get around the limits of scripts." ];
const NETWORK: Rule = [ "medium", "Sends or fetches data over the network, so it could send notes elsewhere." ];
const LOCAL_ADDRESS: Rule = [ "high", "Names an address on the server itself or on its private network." ];
const HIDDEN_NAME: Rule = [ "medium", "Calls a function by a name that is only known while the script runs." ];
const ENCODED: Rule = [ "medium", "Decodes hidden text, which is a common way to hide what a script does." ];
const SECRETS: Rule = [ "high", "Reads tokens, passwords or settings of this Trilium." ];
const DATABASE: Rule = [ "medium", "Changes the database directly, past the checks and the history of notes." ];
const FILES: Rule = [ "medium", "Writes files on the server." ];
const PASSED_API: Rule = [ "medium", "Hands the whole script API to other code, so its use can't be followed." ];
const PATCHES: Rule = [ "high", "Changes how built-in objects work for all of Trilium." ];
const MODULE: Rule = [ "high", "Loads a module that isn't on the list of harmless ones." ];
const UNPARSABLE: Rule = [ "high", "Can't be read as JavaScript, so it can't be checked." ];
const UNREADABLE: Rule = [ "medium", "Is written so that people can't read it, as minified or obfuscated code is." ];
const HTML_CODE: Rule = [ "medium", "Is a page with code of its own." ];

/** Names that scripts have no harmless use for, unless they declare them themselves. */
const GLOBALS = new Map<string, Rule>([
    ...rules(PROCESS, "process", "global", "globalThis", "__dirname", "__filename", "apiContext"),
    ...rules(DYNAMIC_CODE, "eval", "Function", "WebAssembly", "importScripts"),
    ...rules(INTERNALS, "Reflect", "Proxy"),
    ...rules(NETWORK, "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Request"),
    ...rules(ENCODED, "atob", "unescape")
]);
const PROPERTIES = new Map<string, Rule>([
    ...rules(INTERNALS, "constructor", "__proto__", "getPrototypeOf", "setPrototypeOf", "prepareStackTrace",
        "captureStackTrace", "callee", "__defineGetter__", "__defineSetter__", "__lookupGetter__",
        "__lookupSetter__", "__private"),
    ...rules(PROCESS, "mainModule", "getBuiltinModule", "_linkedBinding", "dlopen"),
    ...rules(NETWORK, "axios", "fetch", "ajax", "sendBeacon", "XMLHttpRequest", "WebSocket"),
    ...rules(DYNAMIC_CODE, "eval", "Function"),
    ...rules(ENCODED, "fromCharCode", "fromCodePoint", "atob"),
    ...rules(SECRETS, "getEtapiToken", "getEtapiTokens", "getOptions"),
    ...rules(FILES, "backupNow", "exportSubtreeToZipFile")
]);
const HARMLESS_MODULES = new Set([
    "dayjs", "escape-html", "lodash", "marked", "sanitize-html", "turndown", "xml2js"
]);
const READING_SQL_METHODS = new Set([
    "getColumn", "getManyRows", "getMap", "getRawRows", "getRow", "getRowOrNull", "getRows", "getValue",
    "iterateRows", "transactional"
]);
/** Functions that run their first argument, which is text instead of a function when it hides something. */
const CODE_RUNNERS = new Set([ "runOnFrontend", "runOnBackend", "runAsyncOnBackendWithManualTransactionHandling", "setTimeout", "setInterval" ]);

const SECRET_OPTION = /password|secret|token|salt|hash|encrypted|key$/i;
const SQL_COMMAND = /\b(attach\s+(database\b|')|pragma\s+\w|vacuum\s+into\b|load_extension\s*\()/i;
const SECRET_TABLE = /\b(etapi_tokens|user_data|sessions|collaboration_[a-z]+)\b|\bfrom\s+options\b/i;
const LOCAL_URL = /(?:^|\/\/|@)(?:localhost|127\.\d|0\.0\.0\.0|10\.\d+\.\d|192\.168\.\d|172\.(?:1[6-9]|2\d|3[01])\.\d|169\.254\.\d|\[(?:::1?|f[cde][0-9a-f]{2}:[^\]]*)\])/i;
const LONG_LITERAL = /(["'`])(?:(?!\1).){200,}\1/g;
const LONG_LINE = 2_000;
const MAX_ESCAPES = 20;
const MAX_FINDINGS = 100;
const MAX_EXCERPT = 160;

/**
 * Looks for code that an administrator should read before it runs. It finds known risks in code as it is
 * written. It can't prove that a script is harmless.
 */
export function analyzeScript(env: "backend" | "frontend", sources: ScriptSource[]): ScriptFinding[] {
    const moduleNames = new Set(sources.map(({ title }) => title));
    return sources
        .flatMap((source) => source.kind === "html"
            ? analyzeHtml(source) : new Analysis(env, source, moduleNames).run())
        .slice(0, MAX_FINDINGS);
}

class Analysis {
    private readonly findings = new Map<string, ScriptFinding>();
    private readonly scopes: Set<string>[] = [];
    /** Text that a constant holds, by its name. A name with several declarations is left out. */
    private readonly constants = new Map<string, string | null>();
    /** Variables that hold a member whose name was not known. */
    private readonly hiddenFunctions = new Set<string>();
    private functionDepth = 0;

    constructor(
        private readonly env: "backend" | "frontend",
        private readonly source: ScriptSource,
        private readonly moduleNames: ReadonlySet<string>
    ) {}

    run(): ScriptFinding[] {
        const { code } = this.source;
        let program: AstNode;
        try {
            program = parse(code, {
                ecmaVersion: "latest",
                locations: true,
                allowReturnOutsideFunction: true,
                allowAwaitOutsideFunction: this.env === "frontend"
            }) as unknown as AstNode;
        } catch (e) {
            const line = (e as { loc?: { line: number } }).loc?.line ?? null;
            this.report(UNPARSABLE, line);
            return [ ...this.findings.values() ];
        }

        this.checkReadability(code);
        for (const node of descendants(program)) {
            this.collectConstants(node);
        }
        this.visit(program, null);
        return [ ...this.findings.values() ];
    }

    private visit(node: AstNode, parent: AstNode | null) {
        const opensScope = isScope(node);
        if (opensScope) {
            this.scopes.push(collectScopeNames(node));
        }
        const bindsArguments = /^Function/.test(node.type);
        if (bindsArguments) {
            this.functionDepth++;
        }

        this.check(node, parent);
        for (const child of children(node)) {
            this.visit(child, node);
        }

        if (bindsArguments) {
            this.functionDepth--;
        }
        if (opensScope) {
            this.scopes.pop();
        }
    }

    private check(node: AstNode, parent: AstNode | null) {
        switch (node.type) {
            case "Identifier":
                if (isReference(node, parent)) {
                    this.checkIdentifier(node, parent);
                }
                break;
            case "MemberExpression":
                this.checkMember(node);
                break;
            case "Property":
                if (parent?.type === "ObjectPattern") {
                    this.checkPropertyName(this.keyOf(node, "key"), node);
                    if (node.computed && this.keyOf(node, "key") === null) {
                        this.report(HIDDEN_NAME, node);
                    }
                }
                break;
            case "ImportExpression":
                this.report(MODULE, node);
                break;
            case "CallExpression":
            case "NewExpression":
                this.checkCall(node);
                break;
            case "AssignmentExpression":
                if (isPrototypeMember(node.left as AstNode)) {
                    this.report(PATCHES, node);
                }
                break;
            case "Literal":
            case "TemplateElement":
                this.checkText(node);
                break;
        }
    }

    private checkIdentifier(node: AstNode, parent: AstNode | null) {
        const name = String(node.name);
        if (this.isDeclared(name)) {
            return;
        }
        const rule = GLOBALS.get(name);
        if (rule && !(parent?.type === "UnaryExpression" && parent.operator === "typeof")) {
            this.report(rule, node);
        }
        if (name === "require" && !(parent?.type === "CallExpression" && parent.callee === node)) {
            this.report(MODULE, node);
        }
        if (name === "arguments" && this.functionDepth === 0) {
            this.report(INTERNALS, node);
        }
        if (name === "api" && this.env === "backend" && parent?.type !== "MemberExpression"
            && !(parent?.type === "VariableDeclarator" && (parent.id as AstNode).type === "ObjectPattern"
                && !hasRest(parent.id as AstNode))) {
            this.report(PASSED_API, node);
        }
    }

    private checkMember(node: AstNode) {
        const name = this.keyOf(node, "property");
        this.checkPropertyName(name, node);
        const object = node.object as AstNode;
        if (name === null && object.type === "Identifier" && [ "api", "window", "self", "document" ].includes(String(object.name))) {
            this.report(HIDDEN_NAME, node);
        }
        if (name !== null && this.isSql(object) && !READING_SQL_METHODS.has(name)) {
            this.report(DATABASE, node);
        }
    }

    private checkPropertyName(name: string | null, node: AstNode) {
        const rule = name === null ? undefined : PROPERTIES.get(name);
        if (rule) {
            this.report(rule, node);
        }
    }

    private checkCall(node: AstNode) {
        const callee = unwrap(node.callee as AstNode);
        const [ argument, second ] = node.arguments as AstNode[];
        const name = callee.type === "Identifier" ? String(callee.name)
            : callee.type === "MemberExpression" ? this.keyOf(callee, "property") : null;

        if (callee.type === "MemberExpression" && name === null
            || callee.type === "Identifier" && this.hiddenFunctions.has(String(callee.name))) {
            this.report(HIDDEN_NAME, node);
        }
        if (callee.type === "Identifier" && name === "require" && !this.isDeclared("require")) {
            this.checkRequire(argument, node);
        }
        if (name && CODE_RUNNERS.has(name) && argument && isText(argument)) {
            this.report(DYNAMIC_CODE, node);
        }
        if (name === "template" && this.source.code.includes("lodash")) {
            this.report(DYNAMIC_CODE, node);
        }
        if (name === "getOption") {
            const option = argument ? this.textOf(argument) : null;
            if (option === null || SECRET_OPTION.test(option)) {
                this.report(SECRETS, node);
            }
        }
        if (name === "from" && second && /^(base64|base64url|hex)$/.test(this.textOf(second) ?? "")) {
            this.report(ENCODED, node);
        }
        if ((name === "defineProperty" || name === "defineProperties" || name === "assign")
            && argument && isPrototype(argument)) {
            this.report(PATCHES, node);
        }
    }

    private checkRequire(argument: AstNode | undefined, node: AstNode) {
        const module = argument ? this.textOf(argument) : null;
        if (module === "axios") {
            this.report(NETWORK, node);
        } else if (module === null || !this.moduleNames.has(module) && !HARMLESS_MODULES.has(module)
            && !(this.env === "frontend" && module.startsWith("trilium:"))) {
            this.report(MODULE, node);
        }
    }

    private checkText(node: AstNode) {
        const text = node.type === "TemplateElement"
            ? String((node.value as { cooked?: string }).cooked ?? "")
            : typeof node.value === "string" ? node.value : "";
        if (LOCAL_URL.test(text)) {
            this.report(LOCAL_ADDRESS, node);
        }
        if (SQL_COMMAND.test(text)) {
            this.report(DATABASE, node);
        }
        if (this.env === "backend" && SECRET_TABLE.test(text) && /\bsql\b/i.test(this.source.code)) {
            this.report(SECRETS, node);
        }
    }

    private checkReadability(code: string) {
        for (const [ index, line ] of code.split("\n").entries()) {
            const isLong = line.length > LONG_LINE && line.replace(LONG_LITERAL, "").length > LONG_LINE;
            const escapes = line.match(/\\x[0-9a-f]{2}|\\u00[0-7][0-9a-f]/gi)?.length ?? 0;
            if (isLong || escapes > MAX_ESCAPES || /\b_0x[0-9a-f]{4,}/i.test(line)) {
                this.report(UNREADABLE, index + 1);
                return;
            }
        }
    }

    private collectConstants(node: AstNode) {
        const isAssignment = node.type === "AssignmentExpression";
        if (node.type !== "VariableDeclarator" && !isAssignment) {
            return;
        }
        const target = (isAssignment ? node.left : node.id) as AstNode;
        const value = (isAssignment ? node.right : node.init) as AstNode | null;
        if (target.type !== "Identifier" || !value) {
            return;
        }
        const name = String(target.name);
        this.constants.set(name, this.constants.has(name) ? null : this.textOf(value));
        const inner = unwrap(value);
        // An index that counts or looks up data is common, so only a later call makes it suspicious.
        if (inner.type === "MemberExpression" && this.keyOf(inner, "property") === null) {
            this.hiddenFunctions.add(name);
        }
    }

    /** The name of a member, or `null` when it is only known while the script runs. */
    private keyOf(node: AstNode, field: "key" | "property"): string | null {
        const key = node[field] as AstNode;
        if (!node.computed && (key.type === "Identifier" || key.type === "PrivateIdentifier")) {
            return String(key.name);
        }
        return key.type === "Literal" ? String(key.value) : this.textOf(key);
    }

    /** The text that an expression always has, or `null`. */
    private textOf(node: AstNode): string | null {
        switch (node.type) {
            case "Literal":
                return typeof node.value === "string" || typeof node.value === "number"
                    ? String(node.value) : null;
            case "Identifier":
                return this.constants.get(String(node.name)) ?? null;
            case "TemplateLiteral": {
                const quasis = node.quasis as { value: { cooked?: string } }[];
                const expressions = node.expressions as AstNode[];
                return joinTexts(quasis.flatMap(({ value }, index) => [
                    value.cooked ?? null, index in expressions ? this.textOf(expressions[index]) : ""
                ]));
            }
            case "BinaryExpression":
                return node.operator === "+"
                    ? joinTexts([ this.textOf(node.left as AstNode), this.textOf(node.right as AstNode) ])
                    : null;
            default:
                return null;
        }
    }

    private isSql(node: AstNode) {
        return node.type === "Identifier" && node.name === "sql"
            || node.type === "MemberExpression" && this.keyOf(node, "property") === "sql";
    }

    private isDeclared(name: string) {
        return this.scopes.some((names) => names.has(name));
    }

    private report([ severity, message ]: Rule, at: AstNode | number | null) {
        const line = typeof at === "object" ? at?.loc?.start.line ?? null : at;
        const key = `${message}:${line}`;
        if (!this.findings.has(key)) {
            this.findings.set(key, {
                severity, message, note: this.source.title, line,
                excerpt: excerptOf(this.source.code, line)
            });
        }
    }
}

function analyzeHtml({ title, code }: ScriptSource): ScriptFinding[] {
    const index = code.search(/<script|\son\w+\s*=|javascript:|<iframe/i);
    if (index < 0) {
        return [];
    }
    const line = code.slice(0, index).split("\n").length;
    const [ severity, message ] = HTML_CODE;
    return [ { severity, message, note: title, line, excerpt: excerptOf(code, line) } ];
}

function rules(rule: Rule, ...names: string[]): [ string, Rule ][] {
    return names.map((name) => [ name, rule ]);
}

function excerptOf(code: string, line: number | null) {
    return line === null ? "" : (code.split("\n")[line - 1] ?? "").trim().slice(0, MAX_EXCERPT);
}

function* children(node: AstNode): Generator<AstNode> {
    for (const value of Object.values(node)) {
        for (const item of Array.isArray(value) ? value : [ value ]) {
            if (item && typeof item === "object" && typeof (item as AstNode).type === "string") {
                yield item as AstNode;
            }
        }
    }
}

export function* descendants(node: AstNode): Generator<AstNode> {
    yield node;
    for (const child of children(node)) {
        yield* descendants(child);
    }
}

/** Whether an identifier stands for a variable, rather than naming a property or a label. */
function isReference(node: AstNode, parent: AstNode | null) {
    switch (parent?.type) {
        case "MemberExpression":
            return parent.object === node || !!parent.computed;
        case "Property":
            return parent.value === node || !!parent.computed;
        case "MethodDefinition":
        case "PropertyDefinition":
            return parent.value === node || !!parent.computed;
        case "LabeledStatement":
        case "BreakStatement":
        case "ContinueStatement":
        case "MetaProperty":
            return false;
        default:
            return true;
    }
}

function isText(node: AstNode) {
    return node.type === "Literal" && typeof node.value === "string" || node.type === "TemplateLiteral"
        || node.type === "BinaryExpression" && node.operator === "+";
}

function hasRest(pattern: AstNode) {
    return (pattern.properties as AstNode[]).some(({ type }) => type === "RestElement");
}

function unwrap(node: AstNode): AstNode {
    if (node.type === "ChainExpression") {
        return unwrap(node.expression as AstNode);
    }
    if (node.type === "SequenceExpression") {
        return unwrap((node.expressions as AstNode[]).at(-1) as AstNode);
    }
    return node;
}

function isPrototype(node: AstNode) {
    return node.type === "MemberExpression" && !node.computed
        && (node.property as AstNode).name === "prototype";
}

function isPrototypeMember(node: AstNode) {
    return node.type === "MemberExpression" && isPrototype(node.object as AstNode);
}

function joinTexts(texts: (string | null)[]) {
    return texts.includes(null) ? null : texts.join("");
}
