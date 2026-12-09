interface IconProps {
  size?: number;
}

const defaultSize = 14;

export function EmlPaperclipIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M11.75 7.25 6.9 12.1a2.75 2.75 0 0 1-3.89-3.89l5.55-5.55a1.85 1.85 0 0 1 2.62 2.62L5.9 10.55a.95.95 0 0 1-1.35-1.35l4.45-4.45" />
    </svg>
  );
}

export function EmlDownloadIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M8 2.5v7.5" />
      <path d="m5.25 7.5 2.75 2.75L10.75 7.5" />
      <path d="M2.75 11.75v1a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-1" />
    </svg>
  );
}

export function EmlHeadersIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M2.5 4h3.5M8.5 4h5" />
      <path d="M2.5 8h3.5M8.5 8h5" />
      <path d="M2.5 12h3.5M8.5 12h3.5" />
    </svg>
  );
}

export function EmlImageIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
      <circle cx="5.75" cy="6" r="1" />
      <path d="m2.75 11.25 3.1-3.1 2.4 2.4 1.9-1.9 3.1 3.1" />
    </svg>
  );
}

export function EmlShieldIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M8 2.25 3 4.25v3.6c0 3.05 2.15 5.15 5 5.9 2.85-.75 5-2.85 5-5.9v-3.6L8 2.25Z" />
      <path d="M8 5.5v3" />
      <circle cx="8" cy="10.6" r="0.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function EmlDarkSurfaceIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function EmlPrintIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M4.5 5.5V2.75h7V5.5" />
      <rect x="2.5" y="5.5" width="11" height="5.25" rx="1.25" />
      <path d="M4.5 9.25h7v4h-7v-4Z" fill="var(--bg-canvas)" />
    </svg>
  );
}

export function EmlMinusIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
    >
      <path d="M3.5 8h9" />
    </svg>
  );
}

export function EmlPlusIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
    >
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

export function EmlBackIcon(props: IconProps) {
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
      <path d="M9.75 3.75 5.5 8l4.25 4.25" />
    </svg>
  );
}

export function EmlCopyIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.25" />
      <path d="M10.5 5.5V3.75a1.25 1.25 0 0 0-1.25-1.25h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5a1.25 1.25 0 0 0 1.25 1.25H5.5" />
    </svg>
  );
}

export function EmlCheckIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="m3.5 8.5 3 3 6-6.5" />
    </svg>
  );
}

export function EmlEyeIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? defaultSize}
      height={props.size ?? defaultSize}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" />
      <circle cx="8" cy="8" r="1.75" />
    </svg>
  );
}
