import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface FolderSpec {
  key: string;
  title: string;
  children?: FolderSpec[];
}
interface BookmarkSpec {
  title: string;
  url: string;
  at: string;
  expect: string | null;
  expectNew?: string;
}
interface Fixture {
  name: string;
  description: string;
  folders: FolderSpec[];
  bookmarks: BookmarkSpec[];
}

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');
const RANGES: Record<string, [number, number]> = {
  zh: [70, 90],
  en: [70, 90],
  mixed: [50, 70],
  large: [450, 550],
};

const files = readdirSync(dir).filter((f) => f.endsWith('.json'));

const collectKeys = (folders: FolderSpec[], out: string[] = []): string[] => {
  for (const f of folders) {
    out.push(f.key);
    collectKeys(f.children ?? [], out);
  }
  return out;
};

it('has the four expected fixtures', () => {
  expect(files.sort()).toEqual(['en.json', 'large.json', 'mixed.json', 'zh.json']);
});

describe.each(files)('fixture %s', (file) => {
  const fx = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Fixture;
  const keys = collectKeys(fx.folders);

  it('name matches file name and has a description', () => {
    expect(fx.name).toBe(file.replace(/\.json$/, ''));
    expect(fx.description.length).toBeGreaterThan(0);
  });

  it('folder keys are unique, titles non-empty', () => {
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain('inbox');
    const check = (fs: FolderSpec[]) => {
      for (const f of fs) {
        expect(f.title.trim()).not.toBe('');
        check(f.children ?? []);
      }
    };
    check(fx.folders);
  });

  it('at and expect reference existing folders', () => {
    const valid = new Set(keys);
    for (const b of fx.bookmarks) {
      expect(b.at === 'inbox' || valid.has(b.at), `at: ${b.title}`).toBe(true);
      expect(b.expect === null || valid.has(b.expect), `expect: ${b.title}`).toBe(true);
    }
  });

  it('urls are valid and unique', () => {
    const seen = new Set<string>();
    for (const b of fx.bookmarks) {
      expect(() => new URL(b.url), b.url).not.toThrow();
      expect(seen.has(b.url), `duplicate ${b.url}`).toBe(false);
      seen.add(b.url);
      expect(b.title.trim()).not.toBe('');
    }
  });

  it('expectNew only when expect is null, and then required', () => {
    for (const b of fx.bookmarks) {
      if (b.expect === null) expect(b.expectNew, b.title).toBeTruthy();
      else expect(b.expectNew, b.title).toBeUndefined();
    }
  });

  it('bookmark count is within the expected range', () => {
    const [min, max] = RANGES[fx.name];
    expect(fx.bookmarks.length).toBeGreaterThanOrEqual(min);
    expect(fx.bookmarks.length).toBeLessThanOrEqual(max);
  });

  it('has a mix of inbox / placed / unmatched bookmarks', () => {
    const n = fx.bookmarks.length;
    const inbox = fx.bookmarks.filter((b) => b.at === 'inbox').length;
    expect(inbox / n).toBeGreaterThan(0.55);
    expect(inbox / n).toBeLessThan(0.85);
    expect(fx.bookmarks.some((b) => b.at !== 'inbox' && b.at === b.expect)).toBe(true);
    expect(fx.bookmarks.some((b) => b.at !== 'inbox' && b.expect !== null && b.at !== b.expect)).toBe(true);
    expect(fx.bookmarks.some((b) => b.expect === null)).toBe(true);
  });
});
