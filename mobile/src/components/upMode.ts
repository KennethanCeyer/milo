import type { StreamParser } from '@codemirror/language';

const UP_KEYWORDS = new Set([
  'import', 'from', 'as', 'with', 'out', 'is', 'assert', 'no', 'up', 'down', 'side',
  'match', 'try', 'catch', 'finally', 'throw', 'if', 'else', 'for', 'in', 'while',
  'break', 'continue', 'pass', 'return', 'scope', 'where', 'orderby', 'select',
  'skip', 'take', 'test', 'drop', 'func', 'class', 'interface', 'abstract',
  'virtual', 'extends', 'enum', 'type', 'override', 'const', 'freeze', 'atomic',
  'watch', 'pub', 'priv', 'prot'
]);

const UP_ATOMS = new Set(['true', 'false', 'nil', 'this', 'super', 'it']);

const UP_TYPES = new Set([
  'int', 'int4', 'int8', 'int16', 'int32', 'int64',
  'uint', 'uint4', 'uint8', 'uint16', 'uint32', 'uint64',
  'float', 'float32', 'float64', 'bool', 'byte', 'str', 'list', 'array',
  'Weak', 'Span', 'StrSpan', 'Simd', 'Atomic', 'Lock', 'RwLock', 'Pipe',
  'TypeInfo', 'CancelToken', 'FlowGroup', 'FlowPool', 'ProcessPool', 'Scheduler',
  'Bytes', 'SharedMem', 'StrBuf', 'Map', 'Set', 'Frozen', 'Lazy', 'Stream',
  'Pick', 'Omit', 'DynLib', 'Json', 'Regex', 'File', 'IoRing', 'Date', 'Socket',
  'TcpListener', 'TcpStream', 'HttpServer', 'HttpRequest', 'HttpResponse', 'Error',
  'Numeric', 'Integer', 'Comparable', 'Equatable', 'Printable', 'upflow'
]);

const UP_BUILTINS = new Set([
  'print', 'write', 'eprint', 'format', 'input', 'readLine', 'read_line', 'readN',
  'weak', 'sleep', 'listFill', 'list_fill', 'set', 'pipe', 'len', 'hash',
  'isFrozen', 'is_frozen', 'range', 'sqrt', 'abs', 'min', 'max', 'typeof',
  'reflect', 'stacktrace', 'panic', 'fail', 'formatFloat', 'format_float',
  'clockMs', 'clock_ms', 'syscall', 'isAlive', 'is_alive', 'memLive', 'mem_live',
  'memFreed', 'mem_freed', 'assertEq', 'assert_eq', 'assertNoLeak', 'assert_no_leak'
]);

interface UpState {
  inBlockComment: boolean;
  stringDelim: string | null;
}

export const upMode: StreamParser<UpState> = {
  startState(): UpState {
    return { inBlockComment: false, stringDelim: null };
  },
  token(stream, state): string | null {
    if (state.inBlockComment) {
      if (stream.skipTo('*/')) {
        stream.match('*/');
        state.inBlockComment = false;
      } else {
        stream.skipToEnd();
      }
      return 'comment';
    }

    if (state.stringDelim) {
      while (!stream.eol()) {
        if (stream.match(state.stringDelim)) {
          state.stringDelim = null;
          return 'string';
        }
        if (stream.peek() === '\\') {
          stream.next();
        }
        stream.next();
      }
      return 'string';
    }

    if (stream.eatSpace()) return null;

    if (stream.match('#')) {
      stream.skipToEnd();
      return 'comment';
    }

    if (stream.match('/*')) {
      state.inBlockComment = true;
      return 'comment';
    }

    if (stream.match('```') || stream.match('"""')) {
      state.stringDelim = stream.current();
      return 'string';
    }

    if (stream.match('f"') || stream.match('"') || stream.match('`') || stream.match("'")) {
      const delim = stream.current().slice(-1);
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') {
          stream.next();
        } else if (ch === delim) {
          return 'string';
        }
      }
      if (delim === '`') {
        state.stringDelim = '`';
      }
      return 'string';
    }

    if (stream.match(/^@[A-Za-z_][A-Za-z0-9_]*/)) {
      return 'meta';
    }

    if (
      stream.match(/^0[xX][0-9a-fA-F_]+/) ||
      stream.match(/^0[bB][01_]+/) ||
      stream.match(/^0[oO][0-7_]+/) ||
      stream.match(/^\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?/)
    ) {
      return 'number';
    }

    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current();
      if (UP_KEYWORDS.has(word)) return 'keyword';
      if (UP_ATOMS.has(word)) return 'atom';
      if (UP_TYPES.has(word) || /^[A-Z]/.test(word)) return 'typeName';
      if (UP_BUILTINS.has(word) || stream.peek() === '(') return 'def';
      return 'variableName';
    }

    if (stream.match(/^(?:=>|->|\.\.\.|\.\.|\*\*=|\/\/=|<<=|>>=|\*\*|\/\/|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|==|!=|<=|>=|&&|\|\||<<|>>|[+\-*/%&|^~!<>?=:])/)) {
      return 'operator';
    }

    stream.next();
    return null;
  }
};
