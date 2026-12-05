import { useEffect, useRef } from 'react';
import './RichTextEditor.css';

const RICH_NOTES_PREFIX = '<!--vertion-rich-notes:v1-->';
const ALLOWED_TAGS = new Set(['B', 'BR', 'BLOCKQUOTE', 'DIV', 'EM', 'I', 'LI', 'OL', 'P', 'S', 'STRIKE', 'U', 'UL']);

function sanitizeMarkup(markup: string): string {
  const parsed = new DOMParser().parseFromString(markup, 'text/html');
  const output = document.createElement('div');

  const copySafeNodes = (source: ParentNode, target: Node) => {
    source.childNodes.forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        target.appendChild(document.createTextNode(node.textContent || ''));
        return;
      }
      if (!(node instanceof Element)) return;

      if (!ALLOWED_TAGS.has(node.tagName)) {
        copySafeNodes(node, target);
        return;
      }

      const safeElement = document.createElement(node.tagName.toLowerCase());
      target.appendChild(safeElement);
      copySafeNodes(node, safeElement);
    });
  };

  copySafeNodes(parsed.body, output);
  return output.innerHTML;
}

function getEditorMarkup(value: string): string {
  if (value.startsWith(RICH_NOTES_PREFIX)) {
    return sanitizeMarkup(value.slice(RICH_NOTES_PREFIX.length));
  }

  const safeText = document.createElement('div');
  value.split(/\r?\n/).forEach((line, index) => {
    if (index > 0) safeText.appendChild(document.createElement('br'));
    safeText.appendChild(document.createTextNode(line));
  });
  return safeText.innerHTML;
}

export function RichTextEditor({
  value,
  onChange,
  ariaLabel,
  placeholder,
  className = '',
}: {
  value: string;
  onChange: (value: string) => void;
  ariaLabel: string;
  placeholder: string;
  className?: string;
}) {
  const editorRef = useRef<HTMLDivElement | null>(null);

  const saveEditor = () => {
    const editor = editorRef.current;
    if (!editor) return;
    onChange(`${RICH_NOTES_PREFIX}${sanitizeMarkup(editor.innerHTML)}`);
  };

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const markup = getEditorMarkup(value);
    if (editor.innerHTML !== markup) editor.innerHTML = markup;
  }, [value]);

  const runCommand = (command: string) => {
    editorRef.current?.focus();
    document.execCommand(command, false);
    saveEditor();
  };

  return (
    <div className={`rich-text-editor ${className}`}>
      <div className="rich-text-toolbar" role="toolbar" aria-label="Text formatting">
        <button type="button" aria-label="Bold" title="Bold" onMouseDown={(event) => event.preventDefault()} onClick={() => runCommand('bold')}>
          <strong>B</strong>
        </button>
        <button type="button" aria-label="Italic" title="Italic" onMouseDown={(event) => event.preventDefault()} onClick={() => runCommand('italic')}>
          <em>I</em>
        </button>
        <button type="button" aria-label="Underline" title="Underline" onMouseDown={(event) => event.preventDefault()} onClick={() => runCommand('underline')}>
          <span className="rich-text-underline">U</span>
        </button>
        <button type="button" aria-label="Strikethrough" title="Strikethrough" onMouseDown={(event) => event.preventDefault()} onClick={() => runCommand('strikeThrough')}>
          <s>S</s>
        </button>
        <span className="rich-text-toolbar-divider" aria-hidden="true" />
        <button type="button" aria-label="Bulleted list" title="Bulleted list" onMouseDown={(event) => event.preventDefault()} onClick={() => runCommand('insertUnorderedList')}>
          • List
        </button>
        <button type="button" aria-label="Numbered list" title="Numbered list" onMouseDown={(event) => event.preventDefault()} onClick={() => runCommand('insertOrderedList')}>
          1. List
        </button>
      </div>
      <div
        ref={editorRef}
        className="rich-text-editor-content"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-label={ariaLabel}
        aria-multiline="true"
        data-placeholder={placeholder}
        onInput={saveEditor}
        onKeyDown={(event) => {
          if (event.key !== 'Tab' || event.shiftKey) return;
          event.preventDefault();
          document.execCommand('insertText', false, '  ');
          saveEditor();
        }}
        onPaste={(event) => {
          event.preventDefault();
          const text = event.clipboardData.getData('text/plain');
          document.execCommand('insertText', false, text);
          saveEditor();
        }}
      />
    </div>
  );
}
