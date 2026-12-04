// CodeMirror 6 editor, bundled into static/vendor/editor.js
import { EditorView, basicSetup } from 'codemirror';
import { EditorState, Compartment } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { oneDark } from '@codemirror/theme-one-dark';

window.CM = {
  EditorView, EditorState, Compartment, basicSetup, keymap, indentWithTab,
  markdown, markdownLanguage, languages, oneDark,
};
