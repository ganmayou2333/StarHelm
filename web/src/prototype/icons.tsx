import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function base({ size = 16, ...props }: IconProps): SVGProps<SVGSVGElement> {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    ...props,
  };
}

export function StarMark({ size = 18, ...props }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false" {...props}>
      <path d="M12 1.6c.42 5.1 3.3 8.0 8.4 8.4v4c-5.1.42-7.98 3.3-8.4 8.4h-4c-.42-5.1-3.3-7.98-8.4-8.4v-4c5.1-.42 7.98-3.3 8.4-8.4h4Z" opacity="0.92" />
      <circle cx="12" cy="12" r="2.1" fill="var(--surface-center)" />
    </svg>
  );
}

export function PlusIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M12 5v14M5 12h14" /></svg>;
}

export function MenuIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M4 7h16M4 12h16M4 17h10" /></svg>;
}

export function PanelRightIcon(props: IconProps) {
  return <svg {...base(props)}><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M15 4v16" /></svg>;
}

export function ChevronRightIcon(props: IconProps) {
  return <svg {...base(props)}><path d="m9 6 6 6-6 6" /></svg>;
}

export function ChevronDownIcon(props: IconProps) {
  return <svg {...base(props)}><path d="m6 9 6 6 6-6" /></svg>;
}

export function SlidersIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></svg>;
}

export function BellIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M18 9a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6ZM10 19a2.2 2.2 0 0 0 4 0" /></svg>;
}

export function CloseIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M6 6l12 12M18 6 6 18" /></svg>;
}

export function CopyIcon(props: IconProps) {
  return <svg {...base(props)}><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></svg>;
}

export function CheckIcon(props: IconProps) {
  return <svg {...base(props)}><path d="m5 12.5 4.2 4.2L19 7" /></svg>;
}

export function ArrowUpIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M12 19V5M6 11l6-6 6 6" /></svg>;
}

export function StopIcon(props: IconProps) {
  return <svg {...base(props)}><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none" /></svg>;
}

export function BranchIcon(props: IconProps) {
  return <svg {...base(props)}><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="7" r="2" /><path d="M6 7v10M18 9c0 3.2-3 4.2-6 4.2H6" /></svg>;
}

export function FolderIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z" /></svg>;
}

export function FileIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M7 3.5h6.5L18 8v12a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20V5a1.5 1.5 0 0 1 1-1.5Z" /><path d="M13.5 3.5V8H18" /></svg>;
}

export function MoreIcon(props: IconProps) {
  return <svg {...base(props)}><circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none" /></svg>;
}

export function SunIcon(props: IconProps) {
  return <svg {...base(props)}><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6" /></svg>;
}

export function MoonIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M20 14.5A8 8 0 0 1 9.5 4a8.2 8.2 0 1 0 10.5 10.5Z" /></svg>;
}

export function DetailsIcon(props: IconProps) {
  return <svg {...base(props)}><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 7.8v.2" /></svg>;
}

export function ArrowDownIcon(props: IconProps) {
  return <svg {...base(props)}><path d="M12 5v14M6 13l6 6 6-6" /></svg>;
}
