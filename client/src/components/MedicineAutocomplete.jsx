import { useEffect, useId, useRef, useState } from 'react';

function methodLabel(method) {
  if (method === 'fuzzy') return 'Possible spelling match';
  if (method === 'phonetic') return 'Possible sound-alike';
  if (method === 'prefix') return 'Name completion';
  return '';
}

export default function MedicineAutocomplete({
  value,
  onChange,
  onSelect,
  onCatalogStatus,
  disabled = false,
  label = 'Medicine name'
}) {
  const listId = useId();
  const requestIdRef = useRef(0);
  const activeControllerRef = useRef(null);
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState({
    state: 'idle',
    candidates: [],
    catalog: null,
    error: ''
  });

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    if (disabled) {
      setIsOpen(false);
      return undefined;
    }
    const searchQuery = query.trim();
    if (searchQuery.length < 2) {
      setIsOpen(false);
      setActiveIndex(-1);
      setSearch((current) => ({
        ...current,
        state: searchQuery ? 'too_short' : 'idle',
        candidates: [],
        error: ''
      }));
      return undefined;
    }

    const controller = new AbortController();
    activeControllerRef.current = controller;
    const timeoutId = setTimeout(async () => {
      setSearch((current) => ({ ...current, state: 'loading', error: '' }));
      try {
        const response = await fetch(
          `/api/medicines/search?q=${encodeURIComponent(searchQuery)}&limit=8`,
          { credentials: 'include', signal: controller.signal }
        );
        const result = await response.json();
        if (requestId !== requestIdRef.current) return;
        if (!response.ok) {
          throw new Error(result.error || 'Medicine search is unavailable');
        }
        setSearch({
          state: result.status,
          candidates: result.candidates || [],
          catalog: result.catalog,
          error: ''
        });
        if (result.catalog) onCatalogStatus?.(result.catalog);
        setActiveIndex(-1);
        setIsOpen(true);
      } catch (error) {
        if (error.name === 'AbortError' || requestId !== requestIdRef.current) return;
        setSearch((current) => ({
          ...current,
          state: 'error',
          candidates: [],
          error: error.message || 'Medicine search is unavailable'
        }));
        setIsOpen(true);
      }
    }, 250);

    return () => {
      requestIdRef.current += 1;
      clearTimeout(timeoutId);
      controller.abort();
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
    };
  }, [disabled, query]);

  function choose(candidate) {
    requestIdRef.current += 1;
    activeControllerRef.current?.abort();
    const selectedName = candidate.matchedTerminology.kind === 'brand'
      ? candidate.matchedTerminology.term
      : candidate.canonicalName;
    setQuery('');
    setIsOpen(false);
    setActiveIndex(-1);
    onSelect(candidate, selectedName);
  }

  function handleKeyDown(event) {
    if (event.key === 'ArrowDown' && search.candidates.length) {
      event.preventDefault();
      setIsOpen(true);
      setActiveIndex((index) => (index + 1) % search.candidates.length);
    } else if (event.key === 'ArrowUp' && search.candidates.length) {
      event.preventDefault();
      setIsOpen(true);
      setActiveIndex((index) => (
        index <= 0 ? search.candidates.length - 1 : index - 1
      ));
    } else if (event.key === 'Enter' && isOpen && activeIndex >= 0) {
      event.preventDefault();
      choose(search.candidates[activeIndex]);
    } else if (event.key === 'Escape') {
      setIsOpen(false);
      setActiveIndex(-1);
    }
  }

  const activeCandidateId = activeIndex >= 0
    ? `${listId}-option-${activeIndex}`
    : undefined;

  return (
    <div className="relative">
      <input
        type="text"
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={isOpen && search.candidates.length > 0}
        aria-controls={listId}
        aria-activedescendant={activeCandidateId}
        value={value}
        onChange={(event) => {
          requestIdRef.current += 1;
          activeControllerRef.current?.abort();
          setQuery(event.target.value);
          setIsOpen(false);
          setActiveIndex(-1);
          setSearch((current) => ({
            ...current,
            state: 'idle',
            candidates: [],
            error: ''
          }));
          onChange(event.target.value);
        }}
        onKeyDown={handleKeyDown}
        onFocus={() => {
          if (search.candidates.length) setIsOpen(true);
        }}
        onBlur={() => {
          setIsOpen(false);
          setActiveIndex(-1);
        }}
        disabled={disabled}
        placeholder="e.g. Paracetamol"
        className={`w-full rounded border p-1.5 text-xs text-slate-800 font-medium outline-none focus:border-blue-500 ${
          !value.trim() ? 'border-amber-300 bg-amber-50/40' : 'border-slate-200'
        }`}
      />

      {search.state === 'loading' && (
        <p className="mt-1 text-[10px] text-slate-500" role="status">Searching terminology...</p>
      )}
      {search.state === 'too_short' && (
        <p className="mt-1 text-[10px] text-slate-500" role="status">Type at least 2 characters to search.</p>
      )}
      {search.state === 'unknown' && value.trim().length >= 2 && (
        <p className="mt-1 text-[10px] text-amber-800" role="status">
          Not recognized in the available catalog. Your entered name is retained for clinician review.
        </p>
      )}
      {search.state === 'ambiguous' && (
        <p className="mt-1 text-[10px] text-amber-800" role="status">
          Multiple candidates are available. Review them and select the intended medicine explicitly.
        </p>
      )}
      {search.state === 'error' && (
        <p className="mt-1 text-[10px] text-amber-800" role="status">
          {search.error}. Manual medicine entry remains available.
        </p>
      )}

      {isOpen && search.candidates.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Medicine search results"
          className="absolute left-0 right-0 z-30 mt-1 max-h-64 overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg"
        >
          {search.candidates.map((candidate, index) => {
            const uncertain = ['fuzzy', 'phonetic'].includes(candidate.matchingMethod);
            const kindLabel = candidate.matchedTerminology.kind === 'brand'
              ? 'Brand'
              : candidate.matchedTerminology.kind === 'generic'
                ? 'Generic'
                : 'Alias';
            const method = methodLabel(candidate.matchingMethod);
            return (
              <li
                id={`${listId}-option-${index}`}
                key={`${candidate.terminologyId || candidate.legacyMedicineId}-${candidate.matchingMethod}`}
                role="option"
                aria-selected={activeIndex === index}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(candidate)}
                className={`cursor-pointer px-3 py-2 ${
                  activeIndex === index ? 'bg-blue-50' : 'hover:bg-slate-50'
                }`}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium text-slate-800">{candidate.canonicalName}</span>
                  <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                    {kindLabel}
                  </span>
                </span>
                {candidate.matchedTerminology.term !== candidate.canonicalName && (
                  <span className="block text-[10px] text-slate-500">
                    {kindLabel} name: {candidate.matchedTerminology.term}
                  </span>
                )}
                <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10px] text-slate-500">
                  <span>{candidate.source.name}</span>
                  {candidate.regionalApplicability && (
                    <span>Region: {candidate.regionalApplicability}</span>
                  )}
                  {candidate.sourceIdentifier?.value && (
                    <span>
                      {candidate.legacyMedicineId ? 'Legacy ID' : candidate.sourceIdentifier.system}:
                      {' '}{candidate.sourceIdentifier.value}
                    </span>
                  )}
                </span>
                {method && (
                  <span className={`mt-1 block text-[10px] font-medium ${
                    uncertain ? 'text-amber-800' : 'text-blue-700'
                  }`}>
                    {method}{uncertain ? ' - clinician confirmation required' : ''}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
