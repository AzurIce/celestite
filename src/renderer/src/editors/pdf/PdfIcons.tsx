interface PdfIconProps {
  size?: number;
}

const defaultSize = 14;

export function PdfSidebarIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="1.75" />
      <path d="M5.75 2.5v11" />
    </svg>
  );
}

export function PdfChevronUpIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M4 10l4-4 4 4" />
    </svg>
  );
}

export function PdfChevronDownIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

export function PdfMinusIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M3.5 8h9" />
    </svg>
  );
}

export function PdfPlusIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
    >
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

export function PdfSearchIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="7.25" cy="7.25" r="4.5" />
      <path d="m10.75 10.75 2.75 2.75" />
    </svg>
  );
}

export function PdfRotateIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M12.75 6.5A5 5 0 1 0 11.5 11.5" />
      <path d="M13 3.5v3h-3" />
    </svg>
  );
}

export function PdfInvertIcon(props: PdfIconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="8" cy="8" r="5.25" />
      <path d="M8 2.75v10.5A5.25 5.25 0 0 0 8 2.75Z" fill="currentColor" />
    </svg>
  );
}
