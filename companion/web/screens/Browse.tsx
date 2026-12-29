import React, { useEffect, useState } from 'react';
import { api, type GalleryCard } from '../api';
import { messageOf, Problem } from '../ui';

export function Browse() {
  const [words, setWords] = useState(''), [category, setCategory] = useState(''), [page, setPage] = useState(0);
  const [categories, setCategories] = useState<{ key: string; label: string; count: number }[]>([]);
  const [found, setFound] = useState<{ items: GalleryCard[]; hasMore: boolean }>(), [problem, setProblem] = useState(''), [attempt, setAttempt] = useState(0);

  useEffect(() => { api.facets().then(facets => setCategories(facets.categories), () => {}); }, []); // Only a filter: the list says what is wrong.
  useEffect(() => {
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const next = await api.search({ q: words.trim(), category, page: String(page), sort: words.trim() ? 'relevance' : 'recent' }, stop.signal);
        setFound(before => ({ items: page > 0 && before ? [...before.items, ...next.items] : next.items, hasMore: next.hasMore }));
        setProblem('');
      } catch (error) { if (!stop.signal.aborted) setProblem(messageOf(error)); }
    }, words ? 250 : 0);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [words, category, page, attempt]);

  return (
    <section>
      <h1>Gallery</h1>
      <div className="filters">
        <input type="search" aria-label="Search the gallery" placeholder="Search planners and notebooks" value={words} onChange={event => { setWords(event.target.value); setPage(0); }} />
        <select aria-label="Category" value={category} onChange={event => { setCategory(event.target.value); setPage(0); }}>
          <option value="">All categories</option>
          {categories.map(item => <option key={item.key} value={item.key}>{item.label} ({item.count})</option>)}
        </select>
      </div>
      {problem && <><Problem>{problem}</Problem><button onClick={() => setAttempt(count => count + 1)}>Try again</button></>}
      {!found && !problem && <p className="quiet">Looking through the gallery…</p>}
      {found?.items.length === 0 && <p className="quiet">Nothing matches. Try fewer words or another category.</p>}
      {found && found.items.length > 0 && (
        <ul className="cards">
          {found.items.map(item => (
            <li key={item.id}>
              <a href={`#/planner/${encodeURIComponent(item.id)}`}>
                <span className="cover">{item.thumbnailId && <img src={`/api/thumbnails/${encodeURIComponent(item.thumbnailId)}`} alt="" loading="lazy" />}</span>
                <strong>{item.name}</strong>
                <span className="quiet">by {item.author}{item.pageCount ? ` · ${item.pageCount.toLocaleString('en')} pages` : ''}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {found?.hasMore && <button onClick={() => setPage(count => count + 1)}>Show more</button>}
    </section>
  );
}
