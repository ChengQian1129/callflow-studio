export type ExpectedChangeHint = 'expand' | 'shrink_or_refactor' | 'auto';

export const classifyExpectedChange = (text: string | undefined): ExpectedChangeHint => {
  if (!text) return 'auto';
  const lowered = text.toLowerCase();
  const includes = (patterns: string[]) => patterns.some((p) => lowered.includes(p));
  if (
    includes([
      '\u8ffd\u52a0',
      '\u518d\u52a0',
      '\u540e\u9762\u52a0',
      '\u672b\u5c3e',
      'append',
      'add more',
      'add at the end',
      'extend',
      'append to',
      'follow on',
      'continue with',
    ])
  ) {
    return 'expand';
  }
  if (
    includes([
      '\u7cbe\u7b80',
      '\u7b80\u5316',
      '\u7f29\u77ed',
      '\u5220\u6389',
      '\u5220\u9664\u591a\u4f59',
      '\u5408\u5e76',
      'refactor',
      'simplify',
      'shorten',
      'remove unnecessary',
      'clean up',
    ])
  ) {
    return 'shrink_or_refactor';
  }
  return 'auto';
};

