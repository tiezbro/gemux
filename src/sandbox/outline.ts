import { extname } from 'node:path';
import { createRequire } from 'node:module';
import TreeSitter, { type Language, type Node } from '@vscode/tree-sitter-wasm';

import { prefix } from './read-page.js';
import { sha256 } from './redactor.js';

const extensions: Record<string, string> = {
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.rs': 'rust', '.go': 'go', '.py': 'python', '.pyi': 'python',
};
const grammars = new Map<string, Promise<Language>>();
let initialized: Promise<void> | undefined;

async function grammar(name: string) {
  await (initialized ??= TreeSitter.Parser.init());
  let language = grammars.get(name);
  if (!language) {
    const file = createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter-' + name + '.wasm');
    language = TreeSitter.Language.load(file);
    grammars.set(name, language);
  }
  return language;
}

export interface Declaration {
  kind: string;
  name: string;
  parent?: string;
  signature: string;
  signature_truncated?: boolean;
  start_line: number;
  end_line: number | null;
}

export interface OutlineFile {
  path: string;
  quality: 'complete' | 'empty' | 'unsupported' | 'partial' | 'failed';
  symbols: Declaration[];
  language?: string;
  error?: string;
  truncated?: boolean;
}

interface SymbolRecord {
  declaration: Declaration;
  signatureHash: string;
  digest: string;
}

const kinds: Record<string, string> = {
  function_declaration: 'function', generator_function_declaration: 'function',
  function_definition: 'function', function_item: 'function', function_signature: 'function',
  function_signature_item: 'function', method_definition: 'method', method_signature: 'method',
  method_declaration: 'method', method_elem: 'method', abstract_method_signature: 'method',
  class_declaration: 'class', abstract_class_declaration: 'class', class_definition: 'class',
  interface_declaration: 'interface', type_alias_declaration: 'type', type_item: 'type',
  type_spec: 'type', type_alias: 'type', trait_item: 'trait', struct_item: 'struct',
  enum_item: 'enum', enum_declaration: 'enum',
};

// Only follow declaration containers. In particular, never infer declarations
// from comments, string contents, or function bodies.
function declarations(root: Node, source: string) {
  const records: SymbolRecord[] = [];
  let partial = root.hasError;
  function visit(node: Node, parent?: string, start = node) {
    const type = node.type;
    const children = (owner = parent, beginning?: Node) => {
      for (const child of node.namedChildren) if (child) visit(child, owner, beginning);
    };
    switch (type) {
      case 'program': case 'module': case 'source_file': case 'block': case 'class_body':
      case 'declaration_list': case 'interface_body': case 'interface_type': case 'object_type':
        return children();
      case 'export_statement': case 'decorated_definition': case 'ambient_declaration':
        return children(parent, start);
      case 'lexical_declaration': case 'variable_declaration': case 'type_declaration':
        return children(parent, node.namedChildCount === 1 ? start : undefined);
      case 'impl_item':
        return children(node.childForFieldName('type')?.text);
    }
    let kind = kinds[type];
    let body = node.childForFieldName('body');
    const name = node.childForFieldName('name')?.text ?? node.childForFieldName('property')?.text;
    if (type === 'variable_declarator' || type === 'field_definition' || type === 'public_field_definition') {
      const value = node.childForFieldName('value');
      if (!value || !['arrow_function', 'function_expression', 'generator_function'].includes(value.type)) return;
      body = value.childForFieldName('body');
      kind = 'function';
    }
    if (!name || !kind) return;
    if (type === 'type_spec') {
      const value = node.childForFieldName('type');
      if (value?.type === 'struct_type' || value?.type === 'interface_type') {
        body = value;
        kind = value.type === 'struct_type' ? 'struct' : 'interface';
      }
    }
    const receiver = node.childForFieldName('receiver');
    if (receiver) parent = receiver.firstNamedChild?.childForFieldName('type')?.text.replace(/^\*/, '');
    if (parent && kind === 'function') kind = 'method';

    const raw = source.slice(start.startIndex, body?.startIndex ?? node.endIndex).trim();
    const display = raw.replace(/\s+/g, ' ');
    const signature = prefix(display, 1024);
    if (name.length > 512 || (parent?.length ?? 0) > 512) {
      partial = true;
      return;
    }
    records.push({
      declaration: {
        kind, name, parent, signature, signature_truncated: signature.length < display.length || undefined,
        start_line: start.startPosition.row + 1,
        end_line: node.hasError ? null : node.endPosition.row + 1,
      },
      signatureHash: sha256(raw),
      digest: sha256(node.text),
    });
    if (body && !['function', 'method'].includes(kind)) visit(body, name);
  }
  visit(root);
  return { records, partial };
}

export async function analyze(path: string, source: string): Promise<{
  language?: string;
  quality: OutlineFile['quality'];
  records: SymbolRecord[];
}> {
  const language = extensions[extname(path).toLowerCase()];
  if (!language) return { quality: 'unsupported', records: [] };
  try {
    const syntax = await grammar(language);
    const parser = new TreeSitter.Parser();
    try {
      parser.setLanguage(syntax);
      const deadline = performance.now() + 1000;
      const tree = parser.parse(source, null, { progressCallback: () => performance.now() > deadline });
      if (!tree) return { language, quality: 'failed', records: [] };
      try {
        const { records, partial } = declarations(tree.rootNode, source);
        return { language, records, quality: partial ? 'partial' : records.length ? 'complete' : 'empty' };
      } finally {
        tree.delete();
      }
    } finally {
      parser.delete();
    }
  } catch {
    return { language, quality: 'failed', records: [] };
  }
}
