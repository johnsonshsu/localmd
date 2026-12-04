// Markdown rendering libraries, bundled into static/vendor/mdlib.js
import markdownit from 'markdown-it';
import container from 'markdown-it-container';
import sub from 'markdown-it-sub';
import sup from 'markdown-it-sup';
import ins from 'markdown-it-ins';
import mark from 'markdown-it-mark';
import footnote from 'markdown-it-footnote';
import deflist from 'markdown-it-deflist';
import abbr from 'markdown-it-abbr';
import { full as emoji } from 'markdown-it-emoji';
import taskLists from 'markdown-it-task-lists';
import texmath from 'markdown-it-texmath';
import katex from 'katex';
import hljs from 'highlight.js/lib/common';
import DOMPurify from 'dompurify';

window.MDLib = {
  markdownit, container, sub, sup, ins, mark, footnote, deflist, abbr,
  emoji, taskLists, texmath, katex, hljs, DOMPurify,
};
