'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { useTranslation } from '@/components/providers/LanguageProvider';

export interface SearchableSelectOption {
  value: string;
  label: string;
  subLabel?: string;
  searchText?: string;
  disabled?: boolean;
  disabledReason?: string;
  badge?: React.ReactNode;
}

export interface SearchableSelectProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: SearchableSelectOption[];
  placeholder: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  required?: boolean;
  allowClear?: boolean;
  mono?: boolean;
  className?: string;
  'aria-label'?: string;
}

export function normalizeCompactText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function matchesSearchQuery(
  option: Pick<SearchableSelectOption, 'label' | 'subLabel' | 'searchText' | 'disabledReason'>,
  rawQuery: string
): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;

  const haystack = [
    option.label,
    option.subLabel ?? '',
    option.searchText ?? '',
    option.disabledReason ?? '',
  ]
    .join(' ')
    .toLowerCase();
  const compactHaystack = normalizeCompactText(haystack);

  const tokens = query.split(/\s+/).filter(Boolean);
  const allTokensMatch = tokens.every((token) => {
    if (haystack.includes(token)) return true;
    const compactToken = normalizeCompactText(token);
    return compactToken.length > 0 && compactHaystack.includes(compactToken);
  });
  if (allTokensMatch) return true;

  // Support spaced plate queries matching compact values and vice versa (e.g. "D 8888 GH" <-> "D8888GH")
  const compactQuery = normalizeCompactText(query);
  return compactQuery.length > 0 && compactHaystack.includes(compactQuery);
}

export function filterSearchableOptions(
  options: SearchableSelectOption[],
  rawQuery: string
): SearchableSelectOption[] {
  if (!rawQuery.trim()) return options;
  return options.filter((opt) => matchesSearchQuery(opt, rawQuery));
}

export function findNextEnabledIndex(
  options: ReadonlyArray<Pick<SearchableSelectOption, 'disabled'>>,
  currentIndex: number,
  direction: 1 | -1
): number {
  const len = options.length;
  if (len === 0) return -1;
  for (let step = 1; step <= len; step++) {
    const idx = (currentIndex + direction * step + len * 2) % len;
    if (!options[idx]?.disabled) return idx;
  }
  return -1;
}

interface DropdownGeometry {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  openUpward: boolean;
}

const VIEWPORT_MARGIN = 8;
const PANEL_GAP = 6;
const SEARCH_HEADER_HEIGHT = 56;
const MAX_LIST_HEIGHT = 280;

export function computeDropdownGeometry(
  rect: { left: number; right: number; top: number; bottom: number; width: number },
  viewport: { width: number; height: number }
): DropdownGeometry {
  const maxWidth = Math.max(200, viewport.width - VIEWPORT_MARGIN * 2);
  const width = Math.min(Math.max(rect.width, 220), maxWidth);
  const left = Math.min(
    Math.max(rect.left, VIEWPORT_MARGIN),
    Math.max(VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN)
  );

  const spaceBelow = Math.max(0, viewport.height - rect.bottom - PANEL_GAP - VIEWPORT_MARGIN);
  const spaceAbove = Math.max(0, rect.top - PANEL_GAP - VIEWPORT_MARGIN);
  const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
  const available = openUpward ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(120, Math.min(MAX_LIST_HEIGHT, available - SEARCH_HEADER_HEIGHT));

  if (openUpward) {
    return {
      left,
      bottom: viewport.height - rect.top + PANEL_GAP,
      width,
      maxHeight,
      openUpward: true,
    };
  }
  return {
    left,
    top: rect.bottom + PANEL_GAP,
    width,
    maxHeight,
    openUpward: false,
  };
}

export function SearchableSelect({
  id,
  value,
  onChange,
  options,
  placeholder,
  searchPlaceholder,
  emptyText,
  disabled = false,
  required = false,
  allowClear = false,
  mono = false,
  className = '',
  'aria-label': ariaLabel,
}: SearchableSelectProps) {
  const { t } = useTranslation();
  const generatedId = useId();
  const triggerId = id || `searchable-select-${generatedId}`;
  const listboxId = `${triggerId}-listbox`;

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [geometry, setGeometry] = useState<DropdownGeometry | null>(null);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value]
  );

  const filteredOptions = useMemo(
    () => filterSearchableOptions(options, query),
    [options, query]
  );

  const updateGeometry = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    setGeometry(
      computeDropdownGeometry(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      })
    );
  }, []);

  const closeMenu = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    setQuery('');
    setHighlightedIndex(-1);
    if (restoreFocus) {
      requestAnimationFrame(() => {
        triggerRef.current?.focus({ preventScroll: true });
      });
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    const trigger = triggerRef.current;
    const dialog = trigger?.closest('dialog') ?? null;
    // Portal inside closest <dialog> so native showModal() top-layer & focus guard allow search input focus.
    setPortalTarget(dialog ?? document.body);
    setQuery('');
    updateGeometry();
    setIsOpen(true);

    const selectedIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    setHighlightedIndex(
      selectedIdx >= 0 ? selectedIdx : findNextEnabledIndex(options, -1, 1)
    );
  }, [disabled, options, updateGeometry, value]);

  // Keep highlight valid whenever query filters the option list
  const effectiveHighlightedIndex = useMemo(() => {
    if (
      highlightedIndex >= 0 &&
      highlightedIndex < filteredOptions.length &&
      !filteredOptions[highlightedIndex]?.disabled
    ) {
      return highlightedIndex;
    }
    return findNextEnabledIndex(filteredOptions, -1, 1);
  }, [filteredOptions, highlightedIndex]);

  // Auto-focus search input when panel opens
  useEffect(() => {
    if (!isOpen) return;
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  // Scroll highlighted option into view during keyboard navigation
  useEffect(() => {
    if (!isOpen || effectiveHighlightedIndex < 0) return;
    optionRefs.current[effectiveHighlightedIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [isOpen, effectiveHighlightedIndex]);

  // Close on outside click, reposition on resize/scroll, and intercept Escape before <dialog> closes
  useEffect(() => {
    if (!isOpen) return;

    const dialog = triggerRef.current?.closest('dialog') ?? null;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };

    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && panelRef.current?.contains(target)) return;
      updateGeometry();
    };

    const handleResize = () => {
      updateGeometry();
    };

    const handleDialogCancel = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    };

    const handleKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleResize);
    if (dialog) {
      dialog.addEventListener('cancel', handleDialogCancel, true);
      dialog.addEventListener('keydown', handleKeyDownCapture, true);
    } else {
      window.addEventListener('keydown', handleKeyDownCapture, true);
    }

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize);
      if (dialog) {
        dialog.removeEventListener('cancel', handleDialogCancel, true);
        dialog.removeEventListener('keydown', handleKeyDownCapture, true);
      } else {
        window.removeEventListener('keydown', handleKeyDownCapture, true);
      }
    };
  }, [isOpen, closeMenu, updateGeometry]);

  const handleSelect = (opt: SearchableSelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    closeMenu(true);
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      if (isOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
      return;
    }

    if (!isOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedIndex(findNextEnabledIndex(filteredOptions, effectiveHighlightedIndex, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedIndex(findNextEnabledIndex(filteredOptions, effectiveHighlightedIndex, -1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHighlightedIndex(findNextEnabledIndex(filteredOptions, -1, 1));
    } else if (event.key === 'End') {
      event.preventDefault();
      setHighlightedIndex(findNextEnabledIndex(filteredOptions, 0, -1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filteredOptions[effectiveHighlightedIndex];
      if (target && !target.disabled) {
        handleSelect(target);
      }
    }
  };

  const showClear = allowClear && Boolean(value) && !disabled;

  return (
    <div className={`relative w-full min-w-0 ${className}`}>
      {required && (
        <input
          type="text"
          tabIndex={-1}
          aria-hidden="true"
          required
          value={value}
          onChange={() => {}}
          className="pointer-events-none sr-only"
        />
      )}

      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (isOpen ? closeMenu(true) : openMenu())}
        onKeyDown={handleKeyDown}
        className={`flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-left text-xs font-medium text-slate-900 transition-colors hover:border-slate-400 focus:border-brand-600 focus:outline-none focus:ring-3 focus:ring-brand-500/15 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:opacity-60 ${
          showClear ? 'pr-16' : 'pr-9'
        }`}
      >
        <span className={`min-w-0 flex-1 truncate ${mono ? 'font-mono' : ''} ${selectedOption ? 'text-slate-900' : 'text-slate-500'}`}>
          {selectedOption ? (
            <>
              <span className="font-semibold text-slate-900">{selectedOption.label}</span>
              {selectedOption.subLabel && (
                <span className={`ml-1.5 font-normal text-slate-500 ${mono ? 'font-sans' : ''}`}>
                  {selectedOption.subLabel}
                </span>
              )}
            </>
          ) : (
            placeholder
          )}
        </span>
      </button>

      {showClear && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label={t.common.clearSelection}
          className="absolute right-8 top-1/2 flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
        >
          <Icon name="close" className="size-3.5" />
        </button>
      )}

      <span
        aria-hidden="true"
        className={`pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 transition-transform ${
          isOpen ? 'rotate-180 text-brand-600' : ''
        }`}
      >
        <Icon name="chevronDown" className="size-4" />
      </span>

      {isOpen &&
        portalTarget &&
        geometry &&
        createPortal(
          <div
            ref={panelRef}
            data-lenis-prevent
            style={{
              position: 'fixed',
              left: `${geometry.left}px`,
              width: `${geometry.width}px`,
              ...(geometry.openUpward
                ? { bottom: `${geometry.bottom}px` }
                : { top: `${geometry.top}px` }),
              zIndex: 60,
            }}
            className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl"
            onKeyDown={handleKeyDown}
          >
            {/* Search input header */}
            <div className="flex items-center gap-2 border-b border-slate-100 bg-slate-50/70 px-2.5 py-2">
              <Icon name="search" className="size-4 shrink-0 text-slate-400" />
              <input
                ref={searchInputRef}
                type="text"
                role="searchbox"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setHighlightedIndex(-1);
                }}
                placeholder={searchPlaceholder || t.common.search}
                aria-label={searchPlaceholder || t.common.search}
                aria-controls={listboxId}
                className="min-h-8 w-full min-w-0 bg-transparent text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    setHighlightedIndex(-1);
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                  aria-label={t.common.clearSearch}
                  className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
                >
                  <Icon name="close" className="size-3.5" />
                </button>
              )}
            </div>

            {/* Options listbox */}
            <div
              id={listboxId}
              role="listbox"
              style={{ maxHeight: `${geometry.maxHeight}px` }}
              className="overflow-y-auto overscroll-contain p-1"
            >
              {filteredOptions.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs font-medium text-slate-500">
                  {emptyText || t.common.noMatchingResults}
                </div>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const isSelected = opt.value === value;
                  const isHighlighted = idx === effectiveHighlightedIndex && !opt.disabled;
                  return (
                    <button
                      key={opt.value}
                      ref={(el) => {
                        optionRefs.current[idx] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={opt.disabled || undefined}
                      disabled={opt.disabled}
                      onMouseEnter={() => {
                        if (!opt.disabled) setHighlightedIndex(idx);
                      }}
                      onClick={() => handleSelect(opt)}
                      className={`flex min-h-11 w-full items-center justify-between gap-2.5 rounded-md px-3 py-2 text-left text-xs transition-colors ${
                        opt.disabled
                          ? 'cursor-not-allowed bg-slate-50/70 text-slate-400 opacity-75'
                          : isSelected
                          ? 'cursor-pointer bg-brand-50 text-brand-900'
                          : isHighlighted
                          ? 'cursor-pointer bg-slate-100 text-slate-900'
                          : 'cursor-pointer text-slate-800 hover:bg-slate-100'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`truncate font-semibold ${mono ? 'font-mono' : ''} ${
                              opt.disabled
                                ? 'text-slate-500'
                                : isSelected
                                ? 'text-brand-800'
                                : 'text-slate-900'
                            }`}
                          >
                            {opt.label}
                          </span>
                          {opt.badge}
                        </div>
                        {opt.subLabel && (
                          <p className="mt-0.5 truncate text-[11px] font-normal text-slate-500">
                            {opt.subLabel}
                          </p>
                        )}
                        {opt.disabled && opt.disabledReason && (
                          <p className="mt-0.5 truncate text-[10px] font-medium text-danger-600">
                            {opt.disabledReason}
                          </p>
                        )}
                      </div>
                      {isSelected && (
                        <Icon name="check" className="size-4 shrink-0 text-brand-600" />
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          portalTarget
        )}
    </div>
  );
}
