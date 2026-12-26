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

// The type, never the name, goes into the address of the image: a "," or a "#" in a name would break it, and
// an SVG needs its type to be shown. Scripts in an SVG do not run in an <img>
const imageTypes = new Map([
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['gif', 'image/gif'],
  ['bmp', 'image/bmp'],
  ['svg', 'image/svg+xml'],
  ['webp', 'image/webp'],
  ['ico', 'image/x-icon'],
]);

const DARK_THEME_CLASS = 'pf-v6-theme-dark';

/** Whether the dark theme is on, also when it is switched while the editor is open */
const useDarkTheme = (): boolean =>
  React.useSyncExternalStore(
    (onChange) => {
      const observer = new MutationObserver(onChange);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
      return () => observer.disconnect();
    },
    () => document.documentElement.classList.contains(DARK_THEME_CLASS),
  );

const DocumentRenderer: React.FC<DocumentRendererProps> = ({ fileData, fileName }) => {
  const isDarkTheme = useDarkTheme();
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
  const imageType = imageTypes.get(fileName?.split('.').pop()?.toLowerCase() || '');
  if (imageType) {
    return <img src={`data:${imageType};base64,${fileData}`} alt={fileName} />;
  } else if (textFilesExtensions.includes(fileName?.split('.').pop()?.toLowerCase() || '')) {
    return (
      <CodeEditor
        isLineNumbersVisible={true}
        isReadOnly={true}
        isDarkTheme={isDarkTheme}
        code={decodeText(fileData)}
        isLanguageLabelVisible
        language={getLanguageFromExtension(fileName.split('.').pop()?.toLowerCase() || '')}
        height="100%"
      />
    );
  } else {
    return <p>Unsupported file type</p>;
  }
};

export default DocumentRenderer;
