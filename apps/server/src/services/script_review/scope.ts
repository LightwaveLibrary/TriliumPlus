import type { AstNode } from "./analyze.js";

const SCOPES = new Set([
    "Program", "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "BlockStatement",
    "ForStatement", "ForInStatement", "ForOfStatement", "SwitchStatement", "CatchClause", "ClassExpression",
    "StaticBlock"
]);

export function isScope(node: AstNode) {
    return SCOPES.has(node.type);
}

/** The names that a scope declares, without the ones of the scopes in it. */
export function collectScopeNames(scope: AstNode): Set<string> {
    const names = new Set<string>();
    if (/Function/.test(scope.type)) {
        for (const parameter of scope.params as AstNode[]) {
            addPattern(parameter, names);
        }
        if (scope.type === "FunctionExpression") {
            addPattern(scope.id as AstNode | null, names);
        }
        addVars(scope.body as AstNode, names);
    } else if (scope.type === "ClassExpression") {
        addPattern(scope.id as AstNode | null, names);
    } else if (scope.type === "CatchClause") {
        addPattern(scope.param as AstNode | null, names);
    } else {
        if (scope.type === "Program" || scope.type === "StaticBlock") {
            addVars(scope, names);
        }
        for (const statement of statementsOf(scope)) {
            addDeclaration(statement, names);
        }
    }
    return names;
}

/** The statements directly in a scope, which is where `let`, `const`, classes and functions belong to it. */
function statementsOf(scope: AstNode): AstNode[] {
    const statements = scope.type === "SwitchStatement"
        ? (scope.cases as AstNode[]).flatMap((switchCase) => switchCase.consequent as AstNode[])
        : scope.type === "ForStatement" ? [ scope.init as AstNode | null ]
            : scope.type.startsWith("For") ? [ scope.left as AstNode ] : scope.body as AstNode[];
    return statements.filter((statement) => statement !== null);
}

function addDeclaration(statement: AstNode, names: Set<string>) {
    if (statement.type === "VariableDeclaration") {
        for (const { id } of statement.declarations as { id: AstNode }[]) {
            addPattern(id, names);
        }
    } else if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
        addPattern(statement.id as AstNode, names);
    }
}

/** Adds each `var` of a function, wherever in it the declaration is. */
function addVars(node: AstNode, names: Set<string>) {
    if (node.type === "VariableDeclaration" && node.kind === "var") {
        addDeclaration(node, names);
    }
    for (const value of Object.values(node)) {
        for (const item of (Array.isArray(value) ? value : [ value ]) as (AstNode | null)[]) {
            if (item && typeof item.type === "string" && !/Function|Class/.test(item.type)) {
                addVars(item, names);
            }
        }
    }
}

function addPattern(pattern: AstNode | null, names: Set<string>) {
    switch (pattern?.type) {
        case "Identifier":
            names.add(String(pattern.name));
            break;
        case "ObjectPattern":
            for (const property of pattern.properties as AstNode[]) {
                addPattern((property.type === "RestElement" ? property : property.value) as AstNode, names);
            }
            break;
        case "ArrayPattern":
            for (const element of pattern.elements as (AstNode | null)[]) {
                addPattern(element, names);
            }
            break;
        case "RestElement":
            addPattern(pattern.argument as AstNode, names);
            break;
        case "AssignmentPattern":
            addPattern(pattern.left as AstNode, names);
            break;
    }
}
