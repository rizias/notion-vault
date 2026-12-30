declare module 'semver/functions/valid.js' {
  export default function valid(version: string, options?: boolean | { loose?: boolean }): string | null;
}

declare module 'semver/functions/gt.js' {
  export default function gt(a: string, b: string, options?: boolean | { loose?: boolean }): boolean;
}
