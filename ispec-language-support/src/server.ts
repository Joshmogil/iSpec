import {
  createConnection,
  TextDocuments,
  Diagnostic,
  DiagnosticSeverity,
  ProposedFeatures,
  InitializeParams,
  TextDocumentSyncKind,
  InitializeResult,
  CompletionItem,
  CompletionItemKind,
  TextDocumentPositionParams,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";

// ─────────────────────────────────────────────────────────────────────────────
// Configuration: allowed keywords, predicates, and types
// ─────────────────────────────────────────────────────────────────────────────

const DECLARATION_KEYWORDS = new Set([
  "App",
  "Model",
  "Function",
  "Storage",
  "DataSource",
  "Language",
  "Provider",
  "Api",
  "Feature",
  "Style",
  "UserInterface",
  "ProgramInterface",
  "Objective",
  "Law",
]);

const PREDICATES = new Set([
  "uses",
  "has",
  "takes",
  "produces",
  "optimizes",
  "minimizes",
  "from",
  "belongs_to",
  "importance",
  "risk",
  "frequency",
  "tone",
  "version",
]);

const BUILTIN_TYPES = new Set([
  "String",
  "Number",
  "Int",
  "Boolean",
  "DateTime",
  "List",
  "Map",
  "Set",
]);

// ─────────────────────────────────────────────────────────────────────────────
// Connection and document manager
// ─────────────────────────────────────────────────────────────────────────────

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

// ─────────────────────────────────────────────────────────────────────────────
// Parsed symbol table
// ─────────────────────────────────────────────────────────────────────────────

interface DeclaredEntity {
  name: string;
  kind: string;
  line: number;
  fields: Map<string, { type: string; line: number }>;
}

interface Reference {
  name: string;
  line: number;
  column: number;
  length: number;
  context: "type" | "entity" | "field";
  parentEntity?: string;
}

interface PredicateUsage {
  name: string;
  line: number;
  column: number;
  length: number;
}

interface DeclarationUsage {
  name: string;
  line: number;
  column: number;
  length: number;
}

interface ParseResult {
  entities: Map<string, DeclaredEntity>;
  references: Reference[];
  predicateUsages: PredicateUsage[];
  declarationUsages: DeclarationUsage[];
}

function parseDocument(doc: TextDocument): ParseResult {
  const text = doc.getText();
  const lines = text.split(/\r?\n/);

  const entities = new Map<string, DeclaredEntity>();
  const references: Reference[] = [];
  const predicateUsages: PredicateUsage[] = [];
  const declarationUsages: DeclarationUsage[] = [];

  let currentEntity: DeclaredEntity | null = null;
  let inHasBlock = false;
  let hasBlockIndent = 0;

  // Regex patterns
  const blockDeclRegex =
    /^(\s*)(App|Model|Function|Storage|DataSource|Language|Provider|Api|Feature|Style|UserInterface|ProgramInterface|Objective|Law)\s+([A-Z][A-Za-z0-9_]*)\s*(:)?/;
  const predicateLineRegex = /^(\s*)([a-z][a-zA-Z_]*)\s*(:)/;
  const fieldWithGenericRegex =
    /^(\s*)([a-z][a-zA-Z0-9_]*)\s*(:)\s*([A-Z][A-Za-z0-9_]*)\[([A-Z][A-Za-z0-9_]*)\]/;
  const fieldWithTypeRegex =
    /^(\s*)([a-z][a-zA-Z0-9_]*)\s*(:)\s*([A-Z][A-Za-z0-9_]*)\s*(\/\/.*)?$/;
  const dottedRefRegex = /([A-Z][A-Za-z0-9_]*)\.([a-z][a-zA-Z0-9_]*)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedLine = line.trimStart();
    const currentIndent = line.length - trimmedLine.length;

    // Skip empty lines and comments
    if (trimmedLine === "" || trimmedLine.startsWith("//")) {
      continue;
    }

    // Exit has block if we're back to same or lower indent
    if (inHasBlock && currentIndent <= hasBlockIndent && !line.match(/^\s*$/)) {
      inHasBlock = false;
    }

    // Check for field definitions inside has: block FIRST (before predicate check)
    if (inHasBlock && currentEntity && currentIndent > hasBlockIndent) {
      // Field with generic type: interests: List[String]
      const genericMatch = line.match(fieldWithGenericRegex);
      if (genericMatch) {
        const fieldName = genericMatch[2];
        const outerType = genericMatch[4];
        const innerType = genericMatch[5];

        currentEntity.fields.set(fieldName, {
          type: `${outerType}[${innerType}]`,
          line: i,
        });

        // Check outer type reference
        const colonIdx = line.indexOf(":");
        const outerCol = line.indexOf(outerType, colonIdx);
        if (!BUILTIN_TYPES.has(outerType)) {
          references.push({
            name: outerType,
            line: i,
            column: outerCol,
            length: outerType.length,
            context: "type",
          });
        }

        // Check inner type reference
        const innerCol = line.indexOf(innerType, outerCol + outerType.length);
        if (!BUILTIN_TYPES.has(innerType)) {
          references.push({
            name: innerType,
            line: i,
            column: innerCol,
            length: innerType.length,
            context: "type",
          });
        }
        continue;
      }

      // Field with simple type: recovery: Number
      const fieldMatch = line.match(fieldWithTypeRegex);
      if (fieldMatch) {
        const fieldName = fieldMatch[2];
        const typeName = fieldMatch[4];

        currentEntity.fields.set(fieldName, { type: typeName, line: i });

        // Check type reference
        const colonIdx = line.indexOf(":");
        const typeCol = line.indexOf(typeName, colonIdx);
        if (!BUILTIN_TYPES.has(typeName)) {
          references.push({
            name: typeName,
            line: i,
            column: typeCol,
            length: typeName.length,
            context: "type",
          });
        }
        continue;
      }
    }

    // Check for block declarations (App, Model, Function, etc.)
    const blockMatch = line.match(blockDeclRegex);
    if (blockMatch) {
      const keyword = blockMatch[2];
      const name = blockMatch[3];
      const col = line.indexOf(keyword);

      declarationUsages.push({
        name: keyword,
        line: i,
        column: col,
        length: keyword.length,
      });

      // Track entity for Models, Functions, Storage, DataSource, Api, Provider, Language
      if (["Model", "Function", "Storage", "DataSource", "Api", "Provider", "Language"].includes(keyword)) {
        currentEntity = {
          name,
          kind: keyword,
          line: i,
          fields: new Map(),
        };
        entities.set(name, currentEntity);
        inHasBlock = false;
      } else if (keyword === "App") {
        // Reset context for new App block
        currentEntity = null;
        inHasBlock = false;
      }
      continue;
    }

    // Check for predicate lines (uses:, has:, takes:, etc.)
    const predMatch = line.match(predicateLineRegex);
    if (predMatch) {
      const predName = predMatch[2];
      const col = line.indexOf(predName);

      predicateUsages.push({
        name: predName,
        line: i,
        column: col,
        length: predName.length,
      });

      if (predName === "has" && currentEntity) {
        inHasBlock = true;
        hasBlockIndent = currentIndent;
        continue;
      }

      // Extract value after colon for reference checking
      const colonIndex = line.indexOf(":", col);
      const afterColon = line.substring(colonIndex + 1).trim().split("//")[0].trim();

      if (afterColon && ["uses", "takes", "produces", "from"].includes(predName)) {
        // Check for entity reference
        const refName = afterColon.split(".")[0];
        if (/^[A-Z][A-Za-z0-9_]*$/.test(refName)) {
          const refCol = line.indexOf(refName, colonIndex);
          references.push({
            name: refName,
            line: i,
            column: refCol,
            length: refName.length,
            context: "entity",
          });
        }
      }
      continue;
    }

    // Check for dotted references anywhere: User.recovery
    let dottedMatch;
    dottedRefRegex.lastIndex = 0; // Reset regex state
    while ((dottedMatch = dottedRefRegex.exec(line)) !== null) {
      const entityName = dottedMatch[1];
      const fieldName = dottedMatch[2];
      const matchIndex = dottedMatch.index;

      references.push({
        name: entityName,
        line: i,
        column: matchIndex,
        length: entityName.length,
        context: "entity",
      });

      references.push({
        name: fieldName,
        line: i,
        column: matchIndex + entityName.length + 1,
        length: fieldName.length,
        context: "field",
        parentEntity: entityName,
      });
    }
  }

  return { entities, references, predicateUsages, declarationUsages };
}

// ─────────────────────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────────────────────

function validateDocument(doc: TextDocument): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const { entities, references, predicateUsages, declarationUsages } =
    parseDocument(doc);

  // 1. Check for unknown predicates
  for (const usage of predicateUsages) {
    if (!PREDICATES.has(usage.name)) {
      diagnostics.push({
        severity: DiagnosticSeverity.Error,
        range: {
          start: { line: usage.line, character: usage.column },
          end: { line: usage.line, character: usage.column + usage.length },
        },
        message: `Unknown predicate "${usage.name}". Allowed: ${[...PREDICATES].join(", ")}`,
        source: "ispec",
      });
    }
  }

  // 2. Check for unknown declaration keywords
  for (const usage of declarationUsages) {
    if (!DECLARATION_KEYWORDS.has(usage.name)) {
      diagnostics.push({
        severity: DiagnosticSeverity.Error,
        range: {
          start: { line: usage.line, character: usage.column },
          end: { line: usage.line, character: usage.column + usage.length },
        },
        message: `Unknown declaration keyword "${usage.name}". Allowed: ${[...DECLARATION_KEYWORDS].join(", ")}`,
        source: "ispec",
      });
    }
  }

  // 3. Check for unknown type/entity references
  for (const ref of references) {
    if (ref.context === "type" || ref.context === "entity") {
      // Skip builtin types
      if (BUILTIN_TYPES.has(ref.name)) {
        continue;
      }
      // Check if declared
      if (!entities.has(ref.name)) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: {
            start: { line: ref.line, character: ref.column },
            end: { line: ref.line, character: ref.column + ref.length },
          },
          message: `Unknown ${ref.context} "${ref.name}". Not declared in this file.`,
          source: "ispec",
        });
      }
    }

    // 4. Check field references (User.recovery)
    if (ref.context === "field" && ref.parentEntity) {
      const parent = entities.get(ref.parentEntity);
      if (parent && !parent.fields.has(ref.name)) {
        const availableFields = [...parent.fields.keys()];
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          range: {
            start: { line: ref.line, character: ref.column },
            end: { line: ref.line, character: ref.column + ref.length },
          },
          message: `Unknown field "${ref.name}" on ${ref.parentEntity}. Available fields: ${availableFields.length > 0 ? availableFields.join(", ") : "(none)"}`,
          source: "ispec",
        });
      }
    }
  }

  return diagnostics;
}

// ─────────────────────────────────────────────────────────────────────────────
// Server lifecycle
// ─────────────────────────────────────────────────────────────────────────────

connection.onInitialize((params: InitializeParams): InitializeResult => {
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        triggerCharacters: [".", ":"],
      },
    },
  };
});

documents.onDidChangeContent((change) => {
  const diagnostics = validateDocument(change.document);
  connection.sendDiagnostics({ uri: change.document.uri, diagnostics });
});

documents.onDidOpen((event) => {
  const diagnostics = validateDocument(event.document);
  connection.sendDiagnostics({ uri: event.document.uri, diagnostics });
});

// ─────────────────────────────────────────────────────────────────────────────
// Completion
// ─────────────────────────────────────────────────────────────────────────────

connection.onCompletion((params: TextDocumentPositionParams): CompletionItem[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) {
    return [];
  }

  const { entities } = parseDocument(doc);
  const text = doc.getText();
  const lines = text.split(/\r?\n/);
  const line = lines[params.position.line];
  const linePrefix = line.substring(0, params.position.character);

  // Check for dot completion: "User." -> suggest fields of User
  const dotMatch = linePrefix.match(/([A-Z][A-Za-z0-9_]*)\.([a-z][a-zA-Z0-9_]*)?$/);
  if (dotMatch) {
    const entityName = dotMatch[1];
    const entity = entities.get(entityName);
    if (entity) {
      return [...entity.fields.keys()].map((fieldName) => ({
        label: fieldName,
        kind: CompletionItemKind.Field,
        detail: entity.fields.get(fieldName)?.type,
        insertText: fieldName,
      }));
    }
    return [];
  }

  // Check for colon completion after predicates
  const colonMatch = linePrefix.match(/^\s*(uses|takes|produces|from)\s*:\s*$/);
  if (colonMatch) {
    // Suggest all declared entities
    return [...entities.entries()].map(([name, entity]) => ({
      label: name,
      kind: CompletionItemKind.Class,
      detail: entity.kind,
      insertText: name,
    }));
  }

  // Check for type completion after field name and colon
  const typeMatch = linePrefix.match(/^\s*[a-z][a-zA-Z0-9_]*\s*:\s*$/);
  if (typeMatch) {
    const completions: CompletionItem[] = [];
    
    // Add builtin types
    for (const type of BUILTIN_TYPES) {
      completions.push({
        label: type,
        kind: CompletionItemKind.TypeParameter,
        detail: "builtin type",
        insertText: type,
      });
    }
    
    // Add Model entities as types
    for (const [name, entity] of entities) {
      if (entity.kind === "Model") {
        completions.push({
          label: name,
          kind: CompletionItemKind.Class,
          detail: "Model",
          insertText: name,
        });
      }
    }
    
    return completions;
  }

  // Default: suggest predicates if at start of line (indented)
  const predicateStartMatch = linePrefix.match(/^\s+$/);
  if (predicateStartMatch) {
    return [...PREDICATES].map((pred) => ({
      label: pred,
      kind: CompletionItemKind.Keyword,
      detail: "predicate",
      insertText: pred + ": ",
    }));
  }

  // Suggest declaration keywords at line start
  const declStartMatch = linePrefix.match(/^\s*$/);
  if (declStartMatch) {
    return [...DECLARATION_KEYWORDS].map((kw) => ({
      label: kw,
      kind: CompletionItemKind.Keyword,
      detail: "declaration",
      insertText: kw + " ",
    }));
  }

  return [];
});

documents.listen(connection);
connection.listen();
