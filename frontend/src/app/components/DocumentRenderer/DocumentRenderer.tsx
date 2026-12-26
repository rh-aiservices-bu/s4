import * as React from 'react';
import { CodeEditor, Language } from '@patternfly/react-code-editor';

// Note: MonacoWebpackPlugin automatically bundles Monaco Editor assets
// and configures the loader. No manual configuration needed.

type DocumentRendererProps = {
  fileData: string;
  fileName: string;
};

const getLanguageFromExtension = (extension: string) => {
  switch (extension) {
    case 'js':
      return Language.javascript;
    case 'jsx':
      return Language.javascript;
    case 'ts':
      return Language.typescript;
    case 'tsx':
      return Language.typescript;
    case 'py':
      return Language.python;
    case 'Dockerfile':
      return Language.dockerfile;
    case 'Containerfile':
      return Language.dockerfile;
    case 'java':
      return Language.java;
    case 'xml':
      return Language.xml;
    case 'json':
      return Language.json;
    case 'yaml':
      return Language.yaml;
    case 'yml':
      return Language.yaml;
    case 'sh':
      return Language.shell;
    case 'bash':
      return Language.shell;
    case 'md':
      return Language.markdown;
    case 'html':
      return Language.html;
    case 'css':
      return Language.css;
    // Add more cases as needed
    default:
      return Language.plaintext;
  }
};

/**
 * The text of a file: UTF-8, or UTF-16 if it starts with its byte order mark. A file that is not UTF-8
 * is taken for Windows-1252, the usual encoding of older Western files, unless at least as much of it is
 * good UTF-8 as not: a damaged byte, or a character cut in two, then shows as replacement characters.
 */
const decodeText = (fileData: string): string => {
  const bytes = Uint8Array.from(atob(fileData), (character) => character.charCodeAt(0));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  // In Windows-1252 text hardly any byte above ASCII happens to be UTF-8
  const beyondAscii = utf8.match(/\P{ASCII}/gu) ?? [];
  const bad = beyondAscii.filter((character) => character === '\ufffd').length;
  const good = beyondAscii.length - bad;
  // One damaged byte can make two or three replacement characters
  return bad <= good ? utf8 : new TextDecoder('windows-1252').decode(bytes);
};

const DocumentRenderer: React.FC<DocumentRendererProps> = ({ fileData, fileName }) => {
  const imagesExtensions = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'svg', 'webp', 'ico'];
  const textFilesExtensions = [
    'txt',
    'md',
    'html',
    'css',
    'scss',
    'js',
    'jsx',
    'ts',
    'tsx',
    'json',
    'xml',
    'yml',
    'yaml',
    'java',
    'py',
    'go',
    'php',
    'rb',
    'sh',
    'bash',
    'bat',
    'ps1',
    'psm1',
    'psd1',
    'ps1xml',
    'clj',
    'cljc',
    'cljs',
    'edn',
    'r',
    'rmd',
    'cs',
    'csx',
    'fs',
    'fsx',
    'fsi',
    'vb',
    'vbs',
    'vba',
    'sql',
    'pl',
    'pm',
    't',
    'rs',
    'toml',
    'ini',
    'cfg',
    'conf',
    'cnf',
    'env',
    'properties',
    'csv',
    'tsv',
    'log',
    'gitignore',
    'gitattributes',
    'editorconfig',
    'babelrc',
    'eslintrc',
    'prettierrc',
    'dockerignore',
    'dockerfile',
  ];
  if (imagesExtensions.includes(fileName?.split('.').pop() || '')) {
    return <img src={`data:${fileName};base64,${fileData}`} alt="image" />;
  } else if (textFilesExtensions.includes(fileName?.split('.').pop() || '')) {
    return (
      <CodeEditor
        isLineNumbersVisible={true}
        isReadOnly={true}
        code={decodeText(fileData)}
        isLanguageLabelVisible
        language={getLanguageFromExtension(fileName.split('.').pop() || '')}
        height="100%"
      />
    );
  } else {
    return <p>Unsupported file type</p>;
  }
};

export default DocumentRenderer;
