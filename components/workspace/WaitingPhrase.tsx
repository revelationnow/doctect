import React, { useEffect, useState } from 'react';

const PHRASES = [
  'Sharpening pencils', 'Doodling in the margins', 'Ruling the lines', 'Cogitating', 'Numbering the pages',
  'Untangling the bookmarks', 'Convincing Monday to behave', 'Breaking in the spine', 'Testing the good pens',
  'Straightening the grids', 'Folding tiny page corners', 'Counting the Tuesdays', 'Blotting the ink',
  'Choosing a washi tape', 'Pondering the weekend', 'Lining up the checkboxes',
];
const PHRASE_MS = 3500;

/** Something light to read during a wait. It says nothing about progress, so screen readers skip it: whatever uses it
 * states what is happening in plain words next to it. */
export function WaitingPhrase({ className }: { className?: string }) {
  const [index, setIndex] = useState(() => Math.floor(Math.random() * PHRASES.length));
  useEffect(() => {
    const timer = setInterval(() => setIndex(value => (value + 1) % PHRASES.length), PHRASE_MS);
    return () => clearInterval(timer);
  }, []);
  return <span aria-hidden="true" data-testid="waiting-phrase" className={className}>{PHRASES[index]}…</span>;
}
