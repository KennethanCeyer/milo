import type { StreamParser } from '@codemirror/language';

const LLVM_KEYWORDS = new Set([
  'define', 'declare', 'target', 'triple', 'datalayout', 'source_filename', 'attributes',
  'global', 'constant', 'internal', 'private', 'external', 'linkonce', 'linkonce_odr',
  'weak', 'weak_odr', 'common', 'appending', 'extern_weak', 'dso_local', 'unnamed_addr',
  'local_unnamed_addr', 'align', 'inbounds', 'nuw', 'nsw', 'exact', 'to', 'from', 'label',
  'ret', 'br', 'switch', 'indirectbr', 'invoke', 'resume', 'unreachable', 'call', 'tail',
  'musttail', 'alloca', 'load', 'store', 'fence', 'cmpxchg', 'atomicrmw', 'getelementptr',
  'trunc', 'zext', 'sext', 'fptrunc', 'fpext', 'fptoui', 'fptosi', 'uitofp', 'sitofp',
  'ptrtoint', 'inttoptr', 'bitcast', 'addrspacecast', 'icmp', 'fcmp', 'phi', 'select',
  'add', 'fadd', 'sub', 'fsub', 'mul', 'fmul', 'udiv', 'sdiv', 'fdiv', 'urem', 'srem',
  'frem', 'shl', 'lshr', 'ashr', 'and', 'or', 'xor', 'extractvalue', 'insertvalue',
  'extractelement', 'insertelement', 'shufflevector', 'type', 'opaque', 'entry',
  'eq', 'ne', 'ugt', 'uge', 'ult', 'ule', 'sgt', 'sge', 'slt', 'sle',
  'nounwind', 'readonly', 'readnone', 'nocapture', 'nonnull', 'noalias', 'signext', 'zeroext'
]);

const LLVM_ATOMS = new Set(['true', 'false', 'null', 'undef', 'poison', 'zeroinitializer']);

const LLVM_TYPES = new Set([
  'void', 'half', 'bfloat', 'float', 'double', 'fp128', 'x86_fp80', 'ptr', 'metadata', 'token'
]);

export const llvmMode: StreamParser<Record<string, never>> = {
  startState() {
    return {};
  },
  token(stream): string | null {
    if (stream.eatSpace()) return null;

    if (stream.match(';')) {
      stream.skipToEnd();
      return 'comment';
    }

    if (stream.match('"')) {
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') stream.next();
        else if (ch === '"') break;
      }
      return 'string';
    }

    if (stream.match(/^c"/)) {
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') stream.next();
        else if (ch === '"') break;
      }
      return 'string';
    }

    if (stream.match(/^@[A-Za-z0-9_$.-]+/) || stream.match(/^@"[^"]*"/)) {
      return 'def';
    }

    if (stream.match(/^%[A-Za-z0-9_$.-]+/) || stream.match(/^%"[^"]*"/)) {
      return 'propertyName';
    }

    if (stream.match(/^![A-Za-z0-9_$.-]*/) || stream.match(/^#\d+/)) {
      return 'meta';
    }

    if (stream.match(/^-?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/)) {
      return 'number';
    }

    if (stream.match(/^i\d+\b/)) {
      return 'typeName';
    }

    if (stream.match(/^[A-Za-z_][A-Za-z0-9_.]*/)) {
      const word = stream.current();
      if (LLVM_KEYWORDS.has(word)) return 'keyword';
      if (LLVM_ATOMS.has(word)) return 'atom';
      if (LLVM_TYPES.has(word)) return 'typeName';
      return 'variableName';
    }

    stream.next();
    return null;
  }
};
