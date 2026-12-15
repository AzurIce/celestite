interface IconProps {
  size?: number;
}

export function OfficeChevronUpIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="m4.5 10 3.5-3.5 3.5 3.5" />
    </svg>
  );
}

export function OfficeChevronDownIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
    </svg>
  );
}

export function OfficeChevronLeftIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M10 4.5 6.5 8 10 11.5" />
    </svg>
  );
}

export function OfficeChevronRightIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6.5 4.5 10 8l-3.5 3.5" />
    </svg>
  );
}

export function OfficeMinusIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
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

export function OfficePlusIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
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

export function OfficeSearchIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 14}
      height={props.size ?? 14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <circle cx="7.2" cy="7.2" r="4.2" />
      <path d="m10.5 10.5 3 3" />
    </svg>
  );
}

export function OfficeExternalIcon(props: IconProps) {
  return (
    <svg
      width={props.size ?? 13}
      height={props.size ?? 13}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.35"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M9.5 2.75h3.75V6.5" />
      <path d="M7.25 8.75 13 3" />
      <path d="M12.25 9.5v2.75a1 1 0 0 1-1 1H3.75a1 1 0 0 1-1-1V4.75a1 1 0 0 1 1-1H6.5" />
    </svg>
  );
}
