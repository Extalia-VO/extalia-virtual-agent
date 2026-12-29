import { autoUpdate, flip, FloatingPortal, offset, shift, size, useFloating } from '@floating-ui/react';
import { useCombobox } from 'downshift';
import { useEffect, useId, useState } from 'react';
import type { Messages } from '../../i18n';
import { Icon } from '../../ui/Icon';
import type { SelectOption, SelectProps } from '../../ui/Select';

type Props<T extends string> = Omit<SelectProps<T>, 'renderOption'> & { t: Messages };

/** Keep the original IDs, including the explicit empty choice for chat without a project. */
export function gatewayMatches<T extends string>(options: readonly SelectOption<T>[], query: string) {
  const words = query.normalize('NFC').toLowerCase().trim().split(/\s+/u).filter(Boolean);
  return options.filter(option => {
    const text = [option.label, option.value, option.description].join(' ').normalize('NFC').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** Search is transient. Only a click or keyboard selection can change a saved destination. */
export function GatewaySelect<T extends string>({
  id, t, options, label, value, onChange, disabled = false, placeholder, className = '', title,
  'aria-label': ariaLabel, 'aria-describedby': description, 'aria-invalid': invalid,
}: Props<T>) {
  const generated = useId();
  const copy = t.gatewaySettings.directory;
  const [query, search] = useState<string>();
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  const selected = options.find(option => option.value === value) ?? null;
  const results = query ? gatewayMatches(options, query) : [...options];
  const { isOpen, highlightedIndex, getInputProps, getLabelProps, getMenuProps, getItemProps,
    getToggleButtonProps, closeMenu, setHighlightedIndex } = useCombobox<SelectOption<T>>({
    id: id ?? generated,
    inputId: id ?? generated,
    items: results,
    selectedItem: selected,
    inputValue: query ?? selected?.label ?? '',
    itemToKey: item => item?.value,
    itemToString: item => item?.label ?? '',
    isItemDisabled: item => Boolean(item.disabled),
    stateReducer(state, { type, changes }) {
      if (disabled) return { ...state, isOpen: false };
      switch (type) {
        case useCombobox.stateChangeTypes.InputBlur:
        case useCombobox.stateChangeTypes.InputKeyDownEscape:
          return { ...changes, selectedItem: state.selectedItem, inputValue: state.inputValue, isOpen: false };
        case useCombobox.stateChangeTypes.InputClick:
          return state.isOpen ? state : changes;
        case useCombobox.stateChangeTypes.InputChange:
          return { ...changes, highlightedIndex: -1 };
        default:
          return changes;
      }
    },
    onSelectedItemChange({ selectedItem: option, type }) {
      if (type !== useCombobox.stateChangeTypes.ItemClick && type !== useCombobox.stateChangeTypes.InputKeyDownEnter) return;
      const match = option && options.find(item => item.value === option.value);
      if (!disabled && match && !match.disabled && match.value !== value) onChange(match.value);
    },
    onIsOpenChange({ isOpen }) { if (!isOpen) search(undefined); },
  });
  useEffect(() => { if (disabled) closeMenu(); }, [closeMenu, disabled]);
  useEffect(() => {
    if (highlightedIndex >= results.length) setHighlightedIndex(-1);
  }, [highlightedIndex, results.length, setHighlightedIndex]);

  const open = isOpen && !disabled;
  const { refs: { setReference, setFloating }, floatingStyles } = useFloating({
    open, placement: 'bottom-start', strategy: 'fixed', whileElementsMounted: autoUpdate,
    middleware: [
      offset(5), flip({ padding: 10 }), shift({ padding: 10 }),
      size({ padding: 10, apply({ elements, rects, availableWidth, availableHeight }) {
        Object.assign(elements.floating.style, {
          width: `${Math.min(Math.max(240, rects.reference.width), Math.max(0, availableWidth))}px`,
          maxHeight: `${Math.max(0, Math.min(320, availableHeight))}px`,
        });
      } }),
    ],
  });
  const menuProps = getMenuProps({ ref: setFloating, 'aria-label': ariaLabel ?? label }, { suppressRefError: true });
  return <div className={`radix-select-wrapper gateway-picker ${className}`}>
    {label && <label {...getLabelProps()} className="glass-select-label">{label}</label>}
    <div className="gateway-picker-field" ref={setReference} data-disabled={disabled || undefined} data-open={open || undefined}
      onFocus={event => setDialog(event.currentTarget.closest('dialog'))}>
      <Icon name={open ? 'search' : selected?.icon ?? 'search'} />
      <input {...getInputProps({
        disabled,
        'aria-label': ariaLabel,
        onFocus: event => event.currentTarget.select(),
        onChange: event => search(event.target.value),
        onBlur: () => search(undefined),
        onKeyDown: event => {
          if (event.key === 'Escape' && open) event.stopPropagation();
          if (event.key === 'Enter' && open && !event.nativeEvent.isComposing) event.preventDefault();
        },
      })} type="text" autoComplete="off" spellCheck={false} title={title ?? selected?.description ?? selected?.label}
        aria-label={ariaLabel ?? label} aria-invalid={invalid || undefined} aria-describedby={description} aria-expanded={open}
        placeholder={placeholder ?? copy.choose} />
      <button {...getToggleButtonProps({ disabled, onPointerDown: event => {
        setDialog(event.currentTarget.closest('dialog'));
        event.preventDefault();
      } })} type="button" aria-label={ariaLabel ?? label}>
        <Icon name="chevron" />
      </button>
    </div>
    {open && <FloatingPortal root={dialog ?? undefined} preserveTabOrder={false}>
      <div {...menuProps} style={floatingStyles} className="glass-select-menu gateway-picker-menu">
        {!results.length && <div role="status" className="gateway-picker-empty">{copy.none}</div>}
        {results.map((item, index) => <div key={item.value} {...getItemProps({ index, item })}
          className="gateway-picker-item" data-highlighted={highlightedIndex === index || undefined}>
          <div>
            <strong>{item.label}</strong>
            {item.description && <small>{item.description}</small>}
          </div>
          {item.badge && <span className="badge">{item.badge}</span>}
          {item.value === value && <Icon name="check" />}
        </div>)}
      </div>
    </FloatingPortal>}
  </div>;
}
