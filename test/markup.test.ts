import { describe, expect, it } from 'vitest';
import { decodeEntities, readMarkup } from '../src/radar/markup.js';

/** What a reader of this markup is told, in order. */
function told(s: string, kind: 'xml' | 'html'): string[] {
  const out: string[] = [];
  readMarkup(s, kind, { open: (n, attr) => out.push(`<${n}${attr('t') ? ` t=${attr('t')}` : ''}>`), text: (t) => out.push(t), close: (n) => out.push(`</${n}>`) });
  return out;
}

describe('reading markup', () => {
  it('tells tags, attributes and words in order', () => {
    expect(told('<c r="A1" t="s"><v>12</v></c><br/>', 'xml')).toEqual(['<c t=s>', '<v>', '12', '</v>', '</c>', '<br>', '</br>']);
  });

  it('turns entities into characters and leaves what it does not know', () => {
    expect(decodeEntities('Fees &amp; dues &lt;5&gt; &#8377;100 &#x20B9;5 &rupee; &#0; &#99999999999;')).toBe('Fees & dues <5> ₹100 ₹5 &rupee;    ');
    expect(told('<p>a &amp;lt; b</p>', 'html')).toEqual(['<p>', 'a &lt; b', '</p>']);
  });

  it('skips comments and declarations, and keeps CDATA as it is written', () => {
    expect(told('<?xml version="1.0"?><!DOCTYPE x><!-- <b>no</b> --><d><![CDATA[1 < 2 & 3]]></d>', 'xml')).toEqual(['<d>', '1 < 2 & 3', '</d>']);
  });

  it('never reads scripts and styles as words, in any case', () => {
    expect(told('<P>Hi</P><SCRIPT>if (a<b) steal()</Script ><style>p{}</style>there', 'html')).toEqual(['<p>', 'Hi', '</p>', '<script>', '</script>', '<style>', '</style>', 'there']);
  });

  it('survives what is broken: a lone "<", an open comment, a tag cut off, a script with no end', () => {
    expect(told('5 < 6 and <', 'html').join('')).toBe('5 < 6 and <');
    expect(told('a<!-- b', 'html')).toEqual(['a']);
    expect(told('a<![CDATA[b', 'xml')).toEqual(['a', 'b']);
    expect(told('a<p class="b', 'html')).toEqual(['a']);
    expect(told('a<script>b', 'html')).toEqual(['a', '<script>']);
  });
});
