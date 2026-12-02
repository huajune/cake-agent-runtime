import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, type LucideIcon } from 'lucide-react';
import styles from './index.module.scss';

interface Props {
  label: string;
  icon: LucideIcon;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}

const MENU_GAP = 4;
type MenuStyle = CSSProperties & { '--available-height': string };

export default function FilterSelect({
  label,
  icon: Icon,
  value,
  options,
  onChange,
  disabled,
  className,
}: Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const [menuStyle, setMenuStyle] = useState<MenuStyle>();
  const selected = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const [active, setActive] = useState<number | null>(null);
  const open = !disabled && active !== null && options.length > 0;
  const current = Math.min(active ?? selected, options.length - 1);
  const search = useRef({ text: '', at: 0 });

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!root.current?.contains(target) && !menuRef.current?.contains(target)) setActive(null);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [open]);

  useLayoutEffect(() => {
    const trigger = root.current;
    const menu = menuRef.current;
    if (!open || !trigger || !menu) return;
    const placeMenu = () => {
      const rect = trigger.getBoundingClientRect();
      const viewport = document.documentElement;
      const width = Math.min(rect.width, viewport.clientWidth);
      const below = viewport.clientHeight - rect.bottom - MENU_GAP;
      const above = rect.top - MENU_GAP;
      const opensUp = below < menu.offsetHeight && above > below;
      setMenuStyle({
        left: Math.max(0, Math.min(rect.left, viewport.clientWidth - width)),
        width,
        top: opensUp ? undefined : rect.bottom + MENU_GAP,
        bottom: opensUp ? viewport.clientHeight - rect.top + MENU_GAP : undefined,
        '--available-height': `${Math.max(0, above, below)}px`,
      });
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(trigger)) placeMenu();
    };
    placeMenu();
    const observer = new ResizeObserver(placeMenu);
    observer.observe(trigger);
    observer.observe(menu);
    window.addEventListener('resize', placeMenu);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', placeMenu);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const option = menu?.children[current];
    if (!open || !menu || !(option instanceof HTMLElement)) return;

    // 只滚动选项列表，避免把外层卡片和页面一起滚走。
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < menu.scrollTop) {
      menu.scrollTop = top;
    } else if (bottom > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = bottom - menu.clientHeight;
    }
  }, [current, open, menuStyle]);

  function choose(index: number) {
    onChange(options[index].value);
    setActive(null);
  }

  function handleKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (!options.length || event.altKey || event.metaKey || event.ctrlKey) return;
    switch (event.key) {
      case 'ArrowDown':
        setActive(open ? Math.min(current + 1, options.length - 1) : selected);
        break;
      case 'ArrowUp':
        setActive(open ? Math.max(current - 1, 0) : selected);
        break;
      case 'Home':
        setActive(0);
        break;
      case 'End':
        setActive(options.length - 1);
        break;
      case 'Enter':
      case ' ':
        if (open) choose(current);
        else setActive(selected);
        break;
      case 'Escape':
        if (!open) return;
        setActive(null);
        event.stopPropagation();
        break;
      default: {
        if (event.key.length !== 1) return;
        const now = Date.now();
        const text =
          (now - search.current.at < 600 ? search.current.text : '') + event.key.toLowerCase();
        search.current = { text, at: now };
        const index = options.findIndex((option) => option.label.toLowerCase().startsWith(text));
        if (index !== -1) setActive(index);
      }
    }
    event.preventDefault();
  }

  return (
    <div className={`${styles.root} ${className ?? ''}`} ref={root}>
      <button
        type="button"
        role="combobox"
        aria-label={label}
        aria-controls={id}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-activedescendant={open ? `${id}-${current}` : undefined}
        className={styles.trigger}
        disabled={disabled}
        onClick={() => setActive(open ? null : selected)}
        onBlur={() => setActive(null)}
        onKeyDown={handleKey}
      >
        <Icon size={14} aria-hidden="true" />
        <span>{options[selected]?.label}</span>
        <ChevronDown size={14} className={styles.chevron} aria-hidden="true" />
      </button>
      {createPortal(
        <ul
          ref={menuRef}
          id={id}
          role="listbox"
          aria-label={label}
          className={styles.menu}
          style={menuStyle}
          hidden={!open}
        >
          {open &&
            options.map((option, index) => (
              <li
                key={option.value}
                id={`${id}-${index}`}
                role="option"
                aria-selected={option.value === value}
                data-active={current === index}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(index)}
              >
                <span>{option.label}</span>
                {option.value === value && <Check size={14} aria-hidden="true" />}
              </li>
            ))}
        </ul>,
        document.body,
      )}
    </div>
  );
}
