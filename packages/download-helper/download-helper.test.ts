// DOS time/date は getHours() 等のローカル時刻で計算するため、テストの再現性確保のため UTC 固定
process.env.TZ = 'UTC';

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  type AllocatedAssetPaths,
  type ArchivePathAllocator,
  type AssetKey,
  assetKeyToString,
  type BodyAssetKey,
  type BodyAssetSummary,
  type CoverAssetKey,
  createLegacyArchivePathAllocator,
  DownloadHelper,
  type DownloadJsonObj,
  type DownloadManifest,
  DownloadObject,
  DownloadUtils,
  type DownloadZipOptions,
  type DownloadZipResult,
  type FileObj,
  FileObject,
  joinHtmlFragments,
  type PostSummary,
  type ReadonlyPostObj,
  type Selection,
} from './download-helper';

// ============================================================
// 1. DownloadUtils tests
// ============================================================
describe('DownloadUtils', () => {
  const utils = new DownloadUtils();

  // ----------------------------------------------------------
  // encodeFileName
  // ----------------------------------------------------------
  describe('encodeFileName', () => {
    test('/ を全角に変換', () => {
      expect(utils.encodeFileName('a/b')).toBe('a／b');
    });

    test('\\ を全角に変換', () => {
      expect(utils.encodeFileName('a\\b')).toBe('a＼b');
    });

    test(': を全角に変換', () => {
      expect(utils.encodeFileName('a:b')).toBe('a：b');
    });

    test('* を全角に変換', () => {
      expect(utils.encodeFileName('a*b')).toBe('a＊b');
    });

    test('" を全角に変換', () => {
      expect(utils.encodeFileName('a"b')).toBe('a\u201Cb');
    });

    test('< を全角に変換', () => {
      expect(utils.encodeFileName('a<b')).toBe('a＜b');
    });

    test('> を全角に変換', () => {
      expect(utils.encodeFileName('a>b')).toBe('a＞b');
    });

    test('| を全角に変換', () => {
      expect(utils.encodeFileName('a|b')).toBe('a｜b');
    });

    test(', を全角に変換', () => {
      expect(utils.encodeFileName('a,b')).toBe('a，b');
    });

    test('前後の空白をtrim', () => {
      expect(utils.encodeFileName('  hello  ')).toBe('hello');
    });

    test('変換対象外の文字はそのまま', () => {
      expect(utils.encodeFileName('abc123')).toBe('abc123');
    });

    test('空文字列', () => {
      expect(utils.encodeFileName('')).toBe('');
    });

    test('日本語ファイル名', () => {
      expect(utils.encodeFileName('テスト画像')).toBe('テスト画像');
    });
  });

  // ----------------------------------------------------------
  // encodeURI
  // ----------------------------------------------------------
  describe('encodeURI', () => {
    test('URI予約文字 ; をエンコード', () => {
      expect(utils.encodeURI('a;b')).toBe('a%3Bb');
    });

    test('URI予約文字 ? をエンコード', () => {
      expect(utils.encodeURI('a?b')).toBe('a%3Fb');
    });

    test('URI予約文字 @ をエンコード', () => {
      expect(utils.encodeURI('a@b')).toBe('a%40b');
    });

    test('URI予約文字 & をエンコード', () => {
      expect(utils.encodeURI('a&b')).toBe('a%26b');
    });

    test('URI予約文字 = をエンコード', () => {
      expect(utils.encodeURI('a=b')).toBe('a%3Db');
    });

    test('URI予約文字 + をエンコード', () => {
      expect(utils.encodeURI('a+b')).toBe('a%2Bb');
    });

    test('URI予約文字 $ をエンコード', () => {
      expect(utils.encodeURI('a$b')).toBe('a%24b');
    });

    test('URI予約文字 # をエンコード', () => {
      expect(utils.encodeURI('a#b')).toBe('a%23b');
    });

    test('encodeFileName と組み合わせた結果 (/ はまず全角変換されるためURIエンコードされない)', () => {
      // / → ／ (full-width), then ／ is not a URI reserved char so stays as-is
      expect(utils.encodeURI('a/b')).toBe('a／b');
    });

    test(', は encodeFileName で全角変換されるためURIエンコード対象外', () => {
      // , → ，(full-width), then ， is not a URI reserved char so stays as-is
      expect(utils.encodeURI('a,b')).toBe('a，b');
    });

    test(': は encodeFileName で全角変換されるためURIエンコード対象外', () => {
      // : → ：(full-width)
      expect(utils.encodeURI('a:b')).toBe('a：b');
    });
  });

  // ----------------------------------------------------------
  // escapeHtml
  // ----------------------------------------------------------
  describe('escapeHtml', () => {
    test('& をエスケープ', () => {
      expect(utils.escapeHtml('a&b')).toBe('a&amp;b');
    });

    test('< をエスケープ', () => {
      expect(utils.escapeHtml('a<b')).toBe('a&lt;b');
    });

    test('> をエスケープ', () => {
      expect(utils.escapeHtml('a>b')).toBe('a&gt;b');
    });

    test('" をエスケープ', () => {
      expect(utils.escapeHtml('a"b')).toBe('a&quot;b');
    });

    test("' をエスケープ", () => {
      expect(utils.escapeHtml("a'b")).toBe('a&#39;b');
    });

    test('HTMLメタ文字を含まない文字列はそのまま', () => {
      expect(utils.escapeHtml('hello world')).toBe('hello world');
    });

    test('複数のメタ文字を含む文字列', () => {
      expect(utils.escapeHtml('<div class="a">&</div>')).toBe('&lt;div class=&quot;a&quot;&gt;&amp;&lt;/div&gt;');
    });
  });

  // ----------------------------------------------------------
  // getFileName
  // ----------------------------------------------------------
  describe('getFileName', () => {
    test('単一ファイル (length=1) → インデックスなし', () => {
      expect(utils.getFileName('photo', '.png', 1, 0, true)).toBe('photo.png');
    });

    test('複数ファイル昇順 → _1, _2, ...', () => {
      expect(utils.getFileName('photo', '.png', 3, 0, true)).toBe('photo_1.png');
      expect(utils.getFileName('photo', '.png', 3, 1, true)).toBe('photo_2.png');
      expect(utils.getFileName('photo', '.png', 3, 2, true)).toBe('photo_3.png');
    });

    test('複数ファイル降順 → _N, _N-1, ...', () => {
      expect(utils.getFileName('photo', '.png', 3, 0, false)).toBe('photo_3.png');
      expect(utils.getFileName('photo', '.png', 3, 1, false)).toBe('photo_2.png');
      expect(utils.getFileName('photo', '.png', 3, 2, false)).toBe('photo_1.png');
    });
  });

  // ----------------------------------------------------------
  // isAudio / isImage / isVideo
  // ----------------------------------------------------------
  describe('isAudio', () => {
    test.each(['file.mp3', 'file.m4a', 'file.ogg'])('%s → true', (name) => {
      expect(utils.isAudio(name)).toBe(true);
    });

    test('非音声ファイル → false', () => {
      expect(utils.isAudio('file.png')).toBe(false);
    });
  });

  describe('isImage', () => {
    test.each([
      'file.apng',
      'file.avif',
      'file.gif',
      'file.jpg',
      'file.jpeg',
      'file.png',
      'file.svg',
      'file.webp',
    ])('%s → true', (name) => {
      expect(utils.isImage(name)).toBe(true);
    });

    test('非画像ファイル → false', () => {
      expect(utils.isImage('file.mp4')).toBe(false);
    });
  });

  describe('isVideo', () => {
    test.each(['file.mp4', 'file.webm', 'file.ogv'])('%s → true', (name) => {
      expect(utils.isVideo(name)).toBe(true);
    });

    test('非映像ファイル → false', () => {
      expect(utils.isVideo('file.txt')).toBe(false);
    });
  });
});

describe('DownloadObject snapshot', () => {
  function createCollectedObject(): DownloadObject {
    const utils = new DownloadUtils();
    const object = new DownloadObject('creator', utils);
    object.setUrl('https://creator.fanbox.cc/');
    object.setTags(['支援額: 500円', 'tag']);
    const post = object.addPost('post-1', '投稿タイトル');
    post.setInfo(JSON.stringify({ id: 'post-1', title: '投稿タイトル' }));
    post.setTags(['tag']);
    post.setPublishedDatetime('2025-01-02T03:04:05+09:00');
    post.setUpdatedDatetime('2025-02-03T04:05:06+09:00');
    post.setPostType('article');
    const image = post.addFile({
      key: { kind: 'image', assetId: 'image-1' },
      name: '画像',
      extension: 'png',
      url: 'https://downloads.fanbox.cc/image.png',
      metadata: { width: 640, height: 480 },
    });
    const file = post.addFile({
      key: { kind: 'file', assetId: 'file-1' },
      name: '資料',
      extension: 'zip',
      url: 'https://downloads.fanbox.cc/file.zip',
      metadata: { size: 1234 },
    });
    post.setCover('カバー', 'jpg', 'https://downloads.fanbox.cc/cover.jpg');
    post.setHtml(['<p>本文</p>', ...post.getAutoAssignedLinkTag(image), ...post.getAutoAssignedLinkTag(file)]);
    return object;
  }

  test('JSON 往復後も listPosts と任意選択の project が一致する', () => {
    const source = createCollectedObject();
    const restored = DownloadObject.fromSnapshot(
      JSON.parse(JSON.stringify(source.exportSnapshot())),
      new DownloadUtils(),
    );
    const selection: Selection = {
      postIds: new Set(['post-1']),
      extensions: new Set(['.png']),
      includeCover: false,
      includeBody: true,
    };
    const options = { now: new Date('2026-01-02T03:04:05Z') };

    expect(restored.listPosts()).toEqual(source.listPosts());
    expect(restored.project(selection, options)).toEqual(source.project(selection, options));
    expect(restored.project(selection, options).posts[0].htmlText).toContain('選択条件により除外しました');
  });

  test('export した値を変更しても元の DownloadObject は変わらない', () => {
    const source = createCollectedObject();
    const before = source.listPosts();
    const snapshot = source.exportSnapshot() as unknown as {
      tags: string[];
      posts: Array<{ name: string; files: Array<{ metadata: { width?: number } }> }>;
    };
    snapshot.tags[0] = 'changed';
    snapshot.posts[0].name = 'changed';
    snapshot.posts[0].files[0].metadata.width = 1;

    expect(source.listPosts()).toEqual(before);
  });

  test.each([
    ['schemaVersion', (value: Record<string, unknown>) => (value.schemaVersion = 2)],
    [
      'javascript creator URL',
      (value: Record<string, unknown>) => (value.url = 'javascript:fetch("https://evil.test")'),
    ],
    [
      '本文アセットの cover key',
      (value: Record<string, unknown>) =>
        ((value.posts as Array<{ files: Array<{ key: unknown }> }>)[0].files[0].key = { kind: 'cover' }),
    ],
    [
      'カードと異なる参照先',
      (value: Record<string, unknown>) => {
        const posts = value.posts as Array<{ html: Array<string | { assetCard: { body: Array<unknown> } }> }>;
        const card = posts[0].html.find((fragment) => typeof fragment !== 'string');
        if (typeof card !== 'string' && card !== undefined)
          card.assetCard.body[1] = { assetRef: { kind: 'file', assetId: 'file-1' } };
      },
    ],
    [
      '負の metadata',
      (value: Record<string, unknown>) =>
        ((value.posts as Array<{ files: Array<{ metadata: { width: number } }> }>)[0].files[0].metadata.width = -1),
    ],
    [
      'event handler 付き HTML',
      (value: Record<string, unknown>) =>
        ((value.posts as Array<{ html: unknown[] }>)[0].html = [
          '<img class="card-img-top" src="./x" onerror="alert(1)"/>',
        ]),
    ],
    [
      'javascript URL',
      (value: Record<string, unknown>) =>
        ((value.posts as Array<{ html: unknown[] }>)[0].html = ['<a href="javascript:alert(1)">x</a>']),
    ],
    [
      '投稿に存在しないカード key',
      (value: Record<string, unknown>) => {
        const missing = { kind: 'image', assetId: 'missing' };
        (value.posts as Array<{ html: unknown[] }>)[0].html = [
          {
            assetCard: {
              key: missing,
              body: ['<a class="hl" href="', { assetRef: missing }, '">x</a>'],
            },
          },
        ];
      },
    ],
  ])('%s を含む外部 snapshot を拒否する', (_label, mutate) => {
    const value = JSON.parse(JSON.stringify(createCollectedObject().exportSnapshot())) as Record<string, unknown>;
    mutate(value);
    expect(() => DownloadObject.fromSnapshot(value, new DownloadUtils())).toThrow('DownloadObject snapshot');
  });
});

/** テスト用の最小 manifest (projection が付ける印) */
/** JSON の投稿と 1 対 1 で対応する manifest を後付けする */
const withManifest = (obj: Omit<DownloadJsonObj, 'manifest'>): DownloadJsonObj => ({
  ...obj,
  manifest: testManifest(obj.posts),
});

const testManifest = (posts: DownloadJsonObj['posts'] = []): DownloadManifest => {
  // manifest は JSON の投稿・アセットと 1 対 1 で対応し、記録した選択条件とも矛盾しない
  // ものだけが検証を通る
  const manifestPosts = posts.map((post, i) => ({
    postId: post.postId,
    archiveDirectory: post.encodedName,
    included: [
      ...post.files.map((file, j) => ({
        kind: 'file' as const,
        assetId: `f${i + 1}-${j + 1}`,
        originalName: file.originalName,
        extension: '',
        archiveName: file.encodedName,
      })),
      ...(post.cover
        ? [{ kind: 'cover' as const, originalName: 'cover', extension: '', archiveName: post.cover.name }]
        : []),
    ],
    excluded: [],
  }));
  return {
    schemaVersion: 1,
    creatorId: 'creator-id',
    generatedAt: '2026-08-23T00:00:00.000Z',
    selection: {
      postIds: manifestPosts.map((it) => it.postId),
      // 添付は extension を '' として作っているので、選択集合にも '' を入れる
      extensions: [''],
      includeCover: true,
      includeBody: posts.every((post) => post.bodyIncluded),
    },
    posts: manifestPosts,
    excludedPosts: [],
  };
};

/** manifest の generatedAt を固定するための時刻 */
const FIXED_NOW = new Date('2026-08-23T00:00:00.000Z');

/** テスト用の AssetKey ショートハンド */
const imageKey = (assetId: string): BodyAssetKey => ({ kind: 'image', assetId });

// ============================================================
// 2. FileObject tests
// ============================================================
describe('FileObject', () => {
  const utils = new DownloadUtils();

  const createFileObject = (
    name: string,
    url: string,
    extension = '.png',
    key: AssetKey = imageKey('a1'),
  ): FileObject => {
    const fileObj: FileObj = { name, url, extension, key, metadata: {} };
    return new FileObject(fileObj, utils);
  };

  describe('getKey', () => {
    test('登録時の AssetKey がそのまま返る', () => {
      const fo = createFileObject('img', 'https://example.com/img.png', '.png', imageKey('asset-1'));
      expect(fo.getKey()).toEqual({ kind: 'image', assetId: 'asset-1' });
    });
  });

  describe('getEncodedName / getEncodedExtension', () => {
    test('encodeFileName を通した名前が返る', () => {
      const fo = createFileObject('file/name', 'https://example.com/f.png', '.png');
      expect(fo.getEncodedName()).toBe('file／name');
    });

    test('encodeFileName を通した拡張子が返る', () => {
      const fo = createFileObject('file', 'https://example.com/f.png', '.png');
      expect(fo.getEncodedExtension()).toBe('.png');
    });
  });
});

// ============================================================
// 2-b. AssetKey / archive path allocator tests
// ============================================================
describe('assetKeyToString', () => {
  test('cover は sentinel を返す', () => {
    expect(assetKeyToString({ kind: 'cover' })).toBe('cover');
  });

  test('kind を前置するので image と file で同じ assetId でも衝突しない', () => {
    expect(assetKeyToString({ kind: 'image', assetId: 'x' })).toBe('image:x');
    expect(assetKeyToString({ kind: 'file', assetId: 'x' })).toBe('file:x');
  });
});

describe('joinHtmlFragments', () => {
  test('要素の間に区切りを入れる', () => {
    expect(joinHtmlFragments([['a'], ['b']], '-')).toEqual(['a', '-', 'b']);
  });

  test('空の断片列でも区切りは入る (何も描画しない block が区切りごと消えないこと)', () => {
    expect(joinHtmlFragments([['a'], [], ['b']], '-')).toEqual(['a', '-', '-', 'b']);
  });

  test('空配列は空になる', () => {
    expect(joinHtmlFragments([], '-')).toEqual([]);
  });
});

describe('DownloadObject / PostObject の archive path 割り当て', () => {
  const utils = new DownloadUtils();

  /** 投稿を 1 件追加して JSON を得る。allocator を省略すると legacy allocator を使う */
  const build = (
    setup: (downloadObject: DownloadObject) => void,
    allocator?: ArchivePathAllocator,
  ): DownloadJsonObj => {
    const downloadObject = new DownloadObject('creator', utils, allocator);
    setup(downloadObject);
    return JSON.parse(downloadObject.stringify()) as DownloadJsonObj;
  };

  describe('legacy allocator の採番規則', () => {
    test('同名ファイルが 1 件なら添字を付けない', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
      });
      expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(['a.png']);
    });

    test('同名ファイルが複数なら昇順に _1 / _2 を付ける', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
        post.addFile({ key: imageKey('i2'), name: 'a', extension: 'png', url: 'u2' });
      });
      expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(['a_1.png', 'a_2.png']);
    });

    test('同名投稿は降順に _2 / _1 を付ける', () => {
      const json = build((d) => {
        d.addPost('p:same', 'same');
        d.addPost('p:same', 'same');
      });
      expect(json.posts.map((it) => it.encodedName)).toEqual(['same_2', 'same_1']);
    });

    // 同名グループの列挙順は Object.keys のそれに従う。整数に見えるキーが昇順で先に来る挙動も
    // 出力される files の並び順を決めるので、従来の出力を保つために固定する
    test('整数に見える名前のグループが先に、昇順で並ぶ', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        post.addFile({ key: imageKey('i1'), name: '10', extension: 'png', url: 'u1' });
        post.addFile({ key: imageKey('i2'), name: 'alpha', extension: 'png', url: 'u2' });
        post.addFile({ key: imageKey('i3'), name: '2', extension: 'png', url: 'u3' });
      });
      expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(['2.png', '10.png', 'alpha.png']);
    });

    test('ファイル名は encodeFileName を通す', () => {
      const json = build((d) => {
        const post = d.addPost('p:po/st', 'po/st');
        post.addFile({ key: imageKey('i1'), name: 'a/b', extension: 'png', url: 'u1' });
      });
      expect(json.posts[0].encodedName).toBe('po／st');
      expect(json.posts[0].files[0].encodedName).toBe('a／b.png');
    });

    // 従来はカバーだけが情報 JSON では未エンコード、HTML 内の参照ではエンコード済みで、
    // 両者がずれうる入力があった。allocator に集約する際、参照先が実在する側に揃えた
    test('カバーの割り当て名も encodeFileName を通す', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        post.setCover('co/ver', 'jp/g', 'https://example.com/c');
      });
      expect(json.posts[0].cover?.name).toBe('co／ver.jp／g');
    });
  });

  describe('finalize 後の archive path の不変性', () => {
    test('HTML 内の参照と files の encodedName が一致する', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        const a = post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
        const b = post.addFile({ key: imageKey('i2'), name: 'a', extension: 'png', url: 'u2' });
        post.setHtml([...post.getImageLinkTag(a), ...post.getImageLinkTag(b)]);
      });
      const names = json.posts[0].files.map((it) => it.encodedName);
      expect(names).toEqual(['a_1.png', 'a_2.png']);
      for (const name of names) {
        expect(json.posts[0].htmlText).toContain(`href="./${name}"`);
      }
    });

    test('カバーへの参照も割り当て名に解決する', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        const cover = post.setCover('cover', 'png', 'https://example.com/c.png');
        post.setHtml(post.getImageLinkTag(cover));
      });
      expect(json.posts[0].cover?.name).toBe('cover.png');
      expect(json.posts[0].htmlText).toContain('href="./cover.png"');
    });

    test('stringify を繰り返しても同じ結果になる (割り当てが finalize のたびに変わらない)', () => {
      const downloadObject = new DownloadObject('creator', utils);
      const post = downloadObject.addPost('p:post', 'post');
      const a = post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
      post.setHtml(post.getImageLinkTag(a));
      // manifest に生成日時が入るので、両方に同じ now を渡さないとミリ秒差で落ちる
      expect(downloadObject.stringify({ now: FIXED_NOW })).toBe(downloadObject.stringify({ now: FIXED_NOW }));
    });

    test('allocator を差し替えると HTML 内の参照も追随する', () => {
      // 名前にも件数にも依存しない固定名を返す allocator。HTML が採番規則を知らないことの確認
      const positional: ArchivePathAllocator = {
        allocatePostDirectoryNames: (posts) => posts.map((_, index) => `posts${index}`),
        allocateAssetPaths: (post) => ({
          files: post.files.map((file, index) => ({ key: file.key, archiveName: `asset${index}.bin` })),
          coverArchiveName: post.cover ? 'coverAsset.bin' : undefined,
        }),
      };
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        const a = post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
        post.setHtml(post.getImageLinkTag(a));
      }, positional);
      expect(json.posts[0].encodedName).toBe('posts0');
      expect(json.posts[0].files[0].encodedName).toBe('asset0.bin');
      expect(json.posts[0].htmlText).toContain('href="./asset0.bin"');
    });

    test('setHtml に渡した AssetKey を後から書き換えても解決先は変わらない', () => {
      const downloadObject = new DownloadObject('creator', utils);
      const post = downloadObject.addPost('p:post', 'post');
      const key = imageKey('i1');
      const file = post.addFile({ key, name: 'a', extension: 'png', url: 'u1' });
      post.setHtml(post.getImageLinkTag(file));
      (key as { assetId: string }).assetId = 'changed';
      const json = JSON.parse(downloadObject.stringify({ now: FIXED_NOW })) as DownloadJsonObj;
      expect(json.posts[0].htmlText).toContain('href="./a.png"');
    });

    test('投稿に存在しないアセットを参照するカードは例外にする', () => {
      const downloadObject = new DownloadObject('creator', utils);
      const post = downloadObject.addPost('p:post', 'post');
      post.setHtml([{ assetCard: { key: imageKey('missing'), body: [{ assetRef: imageKey('missing') }] } }]);
      expect(() => downloadObject.stringify({ now: FIXED_NOW })).toThrow(
        'HTML が投稿に存在しないアセットを参照しています: image:missing',
      );
    });

    test('カードの中の参照が別のアセットを指していれば setHtml で例外にする', () => {
      const downloadObject = new DownloadObject('creator', utils);
      const post = downloadObject.addPost('p:post', 'post');
      expect(() =>
        post.setHtml([{ assetCard: { key: imageKey('i1'), body: [{ assetRef: imageKey('other') }] } }]),
      ).toThrow('カードの中の参照が別のアセットを指しています');
    });
  });

  test('登録した AssetKey は書き換えられない (identity が後から変わらないこと)', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p:post', 'post');
    const key = imageKey('i1');
    const file = post.addFile({ key, name: 'a', extension: 'png', url: 'u1' });
    // 渡した側のオブジェクトを書き換えても、登録済みの identity は動かない
    (key as { assetId: string }).assetId = 'i2';
    expect(file.getKey()).toEqual({ kind: 'image', assetId: 'i1' });
    // getKey() が返すオブジェクト経由でも書き換えられない (ESM は strict なので TypeError になる)
    expect(() => {
      (file.getKey() as { assetId: string }).assetId = 'i3';
    }).toThrow(TypeError);
    expect(file.getKey()).toEqual({ kind: 'image', assetId: 'i1' });
  });

  test('同じ AssetKey を 2 回追加すると例外になる', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p:post', 'post');
    post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
    expect(() => post.addFile({ key: imageKey('i1'), name: 'b', extension: 'png', url: 'u2' })).toThrow(
      'asset key is duplicated: image:i1',
    );
  });

  // 旧実装は name と url の一致でアセットを同定していたため (FileObject.equals)、両方の参照が
  // a_1.png に解決し a_2.png は ZIP に入るのに誰からも参照されなかった。AssetKey は両者を区別する
  test('name も url も同じで assetId が異なるアセットは、それぞれの archive path を参照する', () => {
    const json = build((d) => {
      const post = d.addPost('p:post', 'post');
      const a = post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'same' });
      const b = post.addFile({ key: imageKey('i2'), name: 'a', extension: 'png', url: 'same' });
      post.setHtml([...post.getImageLinkTag(a), ...post.getImageLinkTag(b)]);
    });
    expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(['a_1.png', 'a_2.png']);
    const hrefs = [...json.posts[0].htmlText.matchAll(/href="\.\/([^"]*)"/g)].map((it) => it[1]);
    expect(hrefs).toEqual(['a_1.png', 'a_2.png']);
  });

  // 旧実装は投稿名でグループ化した辞書を列挙していたため ['A','C','B'] になっていた。
  // 収集順のほうが説明可能で、fanbox-collector は applyTags() で明示設定するのでこの既定は通らない
  test('setTags が呼ばれていなければタグは収集順に集まる', () => {
    const json = build((d) => {
      d.addPost('p:same', 'same').setTags(['A']);
      d.addPost('p:other', 'other').setTags(['B']);
      d.addPost('p:same', 'same').setTags(['C']);
    });
    expect(json.tags).toEqual(['A', 'B', 'C']);
  });

  // allocator が FileObj を返せると、同じ鍵のまま url / name を差し替えたオブジェクトで
  // 出力を書き換えられる。鍵と名前だけを返させ、値は投稿が持つものから取る
  test('allocator は archive 名と並び順だけを決め、URL と元ファイル名は投稿の値が出る', () => {
    const reversed: ArchivePathAllocator = {
      allocatePostDirectoryNames: (posts) => posts.map((_, index) => `post${index}`),
      allocateAssetPaths: (post) => ({
        files: [...post.files].reverse().map((file, index) => ({ key: file.key, archiveName: `x${index}.bin` })),
      }),
    };
    const json = build((d) => {
      const post = d.addPost('p:post', 'post');
      post.addFile({ key: imageKey('i1'), name: 'first', extension: 'png', url: 'url1' });
      post.addFile({ key: imageKey('i2'), name: 'second', extension: 'png', url: 'url2' });
    }, reversed);
    expect(json.posts[0].files).toEqual([
      { url: 'url2', originalName: 'second', encodedName: 'x0.bin' },
      { url: 'url1', originalName: 'first', encodedName: 'x1.bin' },
    ]);
  });

  test('cover の AssetKey を addFile に渡すと例外になる', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p:post', 'post');
    // 型では弾いているので、JS からの呼び出し (契約違反) を再現するために cast する
    expect(() =>
      post.addFile({ key: { kind: 'cover' } as unknown as BodyAssetKey, name: 'a', extension: 'png', url: 'u1' }),
    ).toThrow('cover の AssetKey は本文アセットに使えません');
  });

  describe('allocator の契約違反は finalize で止める', () => {
    /** legacy allocator の結果を加工して契約を破る allocator を作る */
    const brokenAllocator = (
      transform: (allocation: AllocatedAssetPaths, post: ReadonlyPostObj) => AllocatedAssetPaths,
    ): ArchivePathAllocator => {
      const legacy = createLegacyArchivePathAllocator(utils);
      return {
        allocatePostDirectoryNames: (posts) => legacy.allocatePostDirectoryNames(posts),
        allocateAssetPaths: (post) => transform(legacy.allocateAssetPaths(post), post),
      };
    };

    const withTwoFiles = (d: DownloadObject) => {
      const post = d.addPost('p:post', 'post');
      post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
      post.addFile({ key: imageKey('i2'), name: 'b', extension: 'png', url: 'u2' });
    };

    test('アセットを取りこぼすと例外になる (ZIP に入らないファイルを黙って作らない)', () => {
      expect(() =>
        build(
          withTwoFiles,
          brokenAllocator((a) => ({ ...a, files: a.files.slice(0, 1) })),
        ),
      ).toThrow('allocator が返したアセット数が投稿と一致しません');
    });

    test('同じアセットを 2 回返すと例外になる', () => {
      expect(() =>
        build(
          withTwoFiles,
          brokenAllocator((a) => ({ ...a, files: [a.files[0], a.files[0]] })),
        ),
      ).toThrow('allocator が投稿に属さないアセット、または重複したアセットを返しました');
    });

    test('投稿ディレクトリ名の数が投稿と合わないと例外になる', () => {
      const short: ArchivePathAllocator = {
        allocatePostDirectoryNames: () => [],
        allocateAssetPaths: () => ({ files: [] }),
      };
      expect(() =>
        build((d) => {
          d.addPost('p:post', 'post');
        }, short),
      ).toThrow('allocator が返した投稿ディレクトリ名の数が投稿と一致しません');
    });

    test('投稿ディレクトリ名に文字列でない要素があると例外になる', () => {
      const holed: ArchivePathAllocator = {
        allocatePostDirectoryNames: (posts) => new Array<string>(posts.length),
        allocateAssetPaths: () => ({ files: [] }),
      };
      expect(() =>
        build((d) => {
          d.addPost('p:post', 'post');
        }, holed),
      ).toThrow('allocator が返した投稿ディレクトリ名が文字列ではありません');
    });

    test('正規化されていない archive 名は例外になる (HTML 側だけ再正規化されてずれるため)', () => {
      expect(() =>
        build(
          withTwoFiles,
          brokenAllocator((a) => ({ ...a, files: [{ ...a.files[0], archiveName: ' a ' }, a.files[1]] })),
        ),
      ).toThrow('が正規化されていません');
    });

    test('正規化されていない投稿ディレクトリ名は例外になる', () => {
      const raw: ArchivePathAllocator = {
        allocatePostDirectoryNames: () => [' post '],
        allocateAssetPaths: () => ({ files: [] }),
      };
      expect(() =>
        build((d) => {
          d.addPost('p:post', 'post');
        }, raw),
      ).toThrow('投稿ディレクトリ名 (index 0)が正規化されていません');
    });

    test('archive 名が文字列でないと例外になる', () => {
      expect(() =>
        build(
          withTwoFiles,
          brokenAllocator((a) => ({
            ...a,
            files: [{ ...a.files[0], archiveName: undefined as unknown as string }, a.files[1]],
          })),
        ),
      ).toThrow('allocator が返した archive 名が文字列ではありません');
    });

    test('カバーの archive 名が文字列でないと例外になる', () => {
      expect(() =>
        build(
          (d) => {
            d.addPost('p:post', 'post').setCover('cover', 'png', 'u1');
          },
          brokenAllocator((a) => ({ ...a, coverArchiveName: 42 as unknown as string })),
        ),
      ).toThrow('allocator が返したカバーの archive 名が文字列ではありません');
    });

    test('カバーのある投稿に coverArchiveName を返さないと例外になる', () => {
      expect(() =>
        build(
          (d) => {
            d.addPost('p:post', 'post').setCover('cover', 'png', 'u1');
          },
          brokenAllocator((a) => ({ ...a, coverArchiveName: undefined })),
        ),
      ).toThrow('allocator がカバーのある投稿に coverArchiveName を返しませんでした');
    });

    test('カバーの無い投稿に coverArchiveName を返すと例外になる', () => {
      expect(() =>
        build(
          (d) => {
            d.addPost('p:post', 'post');
          },
          brokenAllocator((a) => ({ ...a, coverArchiveName: 'stray.png' })),
        ),
      ).toThrow('allocator がカバーの無い投稿に coverArchiveName を返しました');
    });
  });

  // legacy allocator は投稿内で archive 名が衝突しうる (既知の欠陥)。
  // ValerianDillon/download-helper#41 は採番規則を移動するだけで規則自体は変えないため、ここでは現状を固定するに留める。
  // finalize で例外にすると、投稿タイトルが 'cover' の投稿のような現実的な入力で
  // ダウンロード全体が落ちる。名前の付け方そのものは archive path を postId 由来にする段階で直す
  describe('legacy allocator の既知の名前衝突 (この Issue では直さない)', () => {
    test('別グループの採番が既存の名前と衝突する', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
        post.addFile({ key: imageKey('i2'), name: 'a', extension: 'png', url: 'u2' });
        post.addFile({ key: imageKey('i3'), name: 'a_1', extension: 'png', url: 'u3' });
      });
      expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(['a_1.png', 'a_2.png', 'a_1.png']);
    });

    // 投稿ディレクトリ名も同様に衝突しうる。finalize では止めない (downloadZip の事前検証が
    // showSaveFilePicker より前に弾くので、finalize で止めても早期失敗にならない)
    test('投稿ディレクトリ名が衝突する', () => {
      const json = build((d) => {
        d.addPost('p:a', 'a');
        d.addPost('p:a', 'a');
        d.addPost('p:a_1', 'a_1');
      });
      expect(json.posts.map((it) => it.encodedName)).toEqual(['a_2', 'a_1', 'a_1']);
    });

    // encodeURI は % 自体を符号化しないため、% を含む名前は HTML の参照が実在しないファイルを指す
    test('% を含む archive 名は HTML の参照がずれる', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        const a = post.addFile({ key: imageKey('i1'), name: '%2F', extension: 'png', url: 'u1' });
        post.setHtml(post.getImageLinkTag(a));
      });
      expect(json.posts[0].files[0].encodedName).toBe('%2F.png');
      // 正しくは ./%252F.png であるべきだが、従来からある欠陥として現状を固定する
      expect(json.posts[0].htmlText).toContain('href="./%2F.png"');
    });

    test('カバー名と同名の添付が衝突する', () => {
      const json = build((d) => {
        const post = d.addPost('p:post', 'post');
        post.setCover('cover', 'png', 'cu');
        post.addFile({ key: imageKey('i1'), name: 'cover', extension: 'png', url: 'u1' });
      });
      expect(json.posts[0].cover?.name).toBe('cover.png');
      expect(json.posts[0].files[0].encodedName).toBe('cover.png');
    });
  });

  test('postCount / fileCount は投稿とアセットの総数になる', () => {
    const json = build((d) => {
      const p1 = d.addPost('p:p1', 'p1');
      p1.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
      p1.setCover('cover', 'png', 'https://example.com/c.png');
      d.addPost('p:p2', 'p2');
    });
    expect(json.postCount).toBe(2);
    // fileCount はカバーを含めない (従来の countFile と同じ意味論)
    expect(json.fileCount).toBe(1);
  });
});

describe('DownloadObject.listPosts', () => {
  const utils = new DownloadUtils();
  const fileKey = (assetId: string): BodyAssetKey => ({ kind: 'file', assetId });

  /**
   * 2 つの型が同値かを判定する。
   *
   * 片方向の `extends` だと、広がり (`AssetSummary` への差し戻し) は検出できるが、
   * `never` や過剰な絞り込みは通ってしまう。公開型を固定するには同値である必要がある
   */
  type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;

  // 型レベルの契約。実行時の key の値だけを見るテストでは、files や cover の要素型が
  // AssetSummary へ戻る退行 (= カバーの席に本文アセットの鍵を置ける状態) を検出できない
  const filesKeyIsBodyKey: Equal<PostSummary['files'][number]['key'], BodyAssetKey> = true;
  const coverKeyIsCoverKey: Equal<NonNullable<PostSummary['cover']>['key'], CoverAssetKey> = true;

  test('files の key の型は BodyAssetKey と、cover の key の型は CoverAssetKey と同値である', () => {
    expect([filesKeyIsBodyKey, coverKeyIsCoverKey]).toEqual([true, true]);
  });

  test('収集順で全投稿の postId・name・tags を返す', () => {
    const downloadObject = new DownloadObject('creator', utils);
    downloadObject.addPost('p1', 'first').setTags(['tag-1']);
    downloadObject.addPost('p2', 'second').setTags(['tag-2', 'tag-3']);

    expect(downloadObject.listPosts().map(({ postId, name, tags }) => ({ postId, name, tags }))).toEqual([
      { postId: 'p1', name: 'first', tags: ['tag-1'] },
      { postId: 'p2', name: 'second', tags: ['tag-2', 'tag-3'] },
    ]);
  });

  test('投稿とアセットの形は宣言したフィールドだけで、url や archive path を含まない', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    post.setInfo('{"postId":"p1"}');
    post.setTags(['tag-1']);
    post.setCover('cover', 'png', 'cover-url');
    const file = post.addFile({ key: imageKey('i1'), name: 'image', extension: 'png', url: 'image-url' });
    post.setHtml(post.getImageLinkTag(file));

    // 部分的に射影して比較すると、url や info が増えても通ってしまう。丸ごと突き合わせる
    expect(downloadObject.listPosts()).toEqual([
      {
        postId: 'p1',
        name: 'post',
        tags: ['tag-1'],
        files: [{ key: { kind: 'image', assetId: 'i1' }, name: 'image', extension: '.png', metadata: {} }],
        cover: { key: { kind: 'cover' }, name: 'cover', extension: '.png', metadata: {} },
      },
    ]);
  });

  test('archive path の採番を走らせない', () => {
    // allocator を呼んで結果を捨てる実装でも他のテストは通る。呼ばれたら落ちる allocator で塞ぐ
    const refuse = (): never => {
      throw new Error('listPosts が allocator を呼んだ');
    };
    const downloadObject = new DownloadObject('creator', utils, {
      allocatePostDirectoryNames: refuse,
      allocateAssetPaths: refuse,
    });
    const post = downloadObject.addPost('p1', 'post');
    post.setCover('cover', 'png', 'cover-url');
    post.addFile({ key: imageKey('i1'), name: 'image', extension: 'png', url: 'image-url' });

    expect(() => downloadObject.listPosts()).not.toThrow();
  });

  test('設定した publishedDatetime と postType を投稿サマリーに保持する', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    post.setPublishedDatetime('2026-08-23T00:00:00.000Z');
    post.setPostType('article');

    const [summary] = downloadObject.listPosts();
    expect(summary.publishedDatetime).toBe('2026-08-23T00:00:00.000Z');
    expect(summary.postType).toBe('article');
  });

  test('未設定の publishedDatetime と postType はプロパティを持たない', () => {
    const downloadObject = new DownloadObject('creator', utils);
    downloadObject.addPost('p1', 'post');

    const [summary] = downloadObject.listPosts();
    expect('publishedDatetime' in summary).toBe(false);
    expect('postType' in summary).toBe(false);
  });

  test.each([
    ['JPG', '.jpg'],
    ['', ''],
  ])('拡張子 %s を正規化して %s として返す', (extension, expected) => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    post.addFile({ key: imageKey('i1'), name: 'image', extension, url: 'image-url' });

    expect(downloadObject.listPosts()[0].files[0].extension).toBe(expected);
  });

  test('setCover のカバーを files から分離し未設定時は cover プロパティを持たない', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const withCover = downloadObject.addPost('p1', 'with-cover');
    withCover.setCover('cover', 'JPG', 'cover-url');
    withCover.addFile({ key: imageKey('i1'), name: 'body', extension: 'png', url: 'body-url' });
    downloadObject.addPost('p2', 'without-cover');

    const [covered, uncovered] = downloadObject.listPosts();
    expect(covered.files).toHaveLength(1);
    expect(covered.cover).toEqual({
      key: { kind: 'cover' },
      name: 'cover',
      extension: '.jpg',
      metadata: {},
    });
    expect(uncovered.files).toEqual([]);
    expect('cover' in uncovered).toBe(false);
  });

  test('addFile のメタデータを保持し省略時は空オブジェクトを返す', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    post.addFile({
      key: imageKey('i1'),
      name: 'image',
      extension: 'png',
      url: 'image-url',
      metadata: { size: 42, width: 640, height: 480 },
    });
    post.addFile({ key: fileKey('f1'), name: 'file', extension: 'zip', url: 'file-url' });

    const [summary] = downloadObject.listPosts();
    expect(summary.files[0].metadata).toEqual({ size: 42, width: 640, height: 480 });
    expect(summary.files[1].metadata).toEqual({});
  });

  test('返した metadata を変更しても次回の listPosts に影響しない', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    post.addFile({
      key: imageKey('i1'),
      name: 'image',
      extension: 'png',
      url: 'image-url',
      metadata: { width: 640, height: 480 },
    });

    const first = downloadObject.listPosts();
    Object.assign(first[0].files[0].metadata, { width: 1 });

    expect(downloadObject.listPosts()[0].files[0].metadata).toEqual({ width: 640, height: 480 });
  });

  test('返した files 配列への追加が project の出力を変更しない', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    post.addFile({ key: imageKey('i1'), name: 'image', extension: 'png', url: 'image-url' });

    const before = JSON.stringify(downloadObject.project(downloadObject.selectAll(), { now: FIXED_NOW }));
    const summaries = downloadObject.listPosts();
    const files = summaries[0].files as unknown as BodyAssetSummary[];
    files.push(files[0]);
    const after = JSON.stringify(downloadObject.project(downloadObject.selectAll(), { now: FIXED_NOW }));

    expect(after).toBe(before);
  });

  test.each([0, 1])('listPosts の %i 番目の投稿オブジェクトを呼び出しごとに作り直す', (index) => {
    const downloadObject = new DownloadObject('creator', utils);
    downloadObject.addPost('p1', 'first');
    downloadObject.addPost('p2', 'second');

    const first = downloadObject.listPosts();
    const second = downloadObject.listPosts();
    expect(first).not.toBe(second);
    expect(first[index]).not.toBe(second[index]);
  });

  test('tags・files・アセット・cover も呼び出しごとに作り直し、key だけ共有する', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    post.setTags(['tag-1']);
    const cover = post.setCover('cover', 'png', 'cover-url');
    post.addFile({ key: imageKey('i1'), name: 'image', extension: 'png', url: 'image-url' });

    const [first] = downloadObject.listPosts();
    const [second] = downloadObject.listPosts();
    // 内部表現と分離した summary をキャッシュして返す退行を、ここで塞ぐ
    expect(first.tags).not.toBe(second.tags);
    expect(first.files).not.toBe(second.files);
    expect(first.files[0]).not.toBe(second.files[0]);
    expect(first.files[0].metadata).not.toBe(second.files[0].metadata);
    expect(first.cover).not.toBe(second.cover);
    expect(first.cover?.metadata).not.toBe(second.cover?.metadata);
    expect(first.files[0].key).toBe(second.files[0].key);
    // 呼び出し間で同じであるだけでは足りない。別途キャッシュした鍵を返す実装でも通るので、
    // 内部の FileObj.key そのものを返していることまで確かめる
    expect(first.cover?.key).toBe(cover.getKey() as CoverAssetKey);
    expect(second.cover?.key).toBe(cover.getKey() as CoverAssetKey);
    expect(Object.isFrozen(first.cover?.key)).toBe(true);
  });

  test('files の key は addFile の getKey と同一で凍結されている', () => {
    const downloadObject = new DownloadObject('creator', utils);
    const post = downloadObject.addPost('p1', 'post');
    const file = post.addFile({ key: imageKey('i1'), name: 'image', extension: 'png', url: 'image-url' });

    const summary = downloadObject.listPosts()[0].files[0];
    expect(summary.key).toBe(file.getKey() as BodyAssetKey);
    expect(Object.isFrozen(summary.key)).toBe(true);
  });

  test('投稿がないと空配列を返す', () => {
    const downloadObject = new DownloadObject('creator', utils);

    expect(downloadObject.listPosts()).toEqual([]);
  });
});

// ============================================================
// 2-c. projection tests
// ============================================================
describe('projection', () => {
  const utils = new DownloadUtils();
  const NOW = new Date('2026-08-23T00:00:00.000Z');
  const fileKey = (assetId: string): BodyAssetKey => ({ kind: 'file', assetId });

  /**
   * 同名投稿 3 件・同名ファイル 3 件を含む収集結果を作る。
   *
   * 同名ファイルは拡張子で区別できるようにしてあるので、Selection の拡張子集合だけで
   * 先頭 / 中間 / 末尾のどれでも個別に除外できる
   */
  const build = (): DownloadObject => {
    const d = new DownloadObject('creator', utils);
    const p1 = d.addPost('p1', 'post');
    p1.setCover('cover', 'png', 'cover-url');
    p1.setTags(['tagA']);
    const a = p1.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
    const b = p1.addFile({ key: imageKey('i2'), name: 'a', extension: 'JPG', url: 'u2' });
    const c = p1.addFile({ key: fileKey('f1'), name: 'a', extension: 'pdf', url: 'u3' });
    p1.setHtml([...p1.getImageLinkTag(a), ...p1.getImageLinkTag(b), ...p1.getFileLinkTag(c)]);
    const p2 = d.addPost('p2', 'post');
    p2.setTags(['tagB']);
    const e = p2.addFile({ key: imageKey('i3'), name: 'z', extension: 'png', url: 'u4' });
    p2.setHtml(p2.getImageLinkTag(e));
    const p3 = d.addPost('p3', 'post');
    p3.setTags(['tagC']);
    return d;
  };

  const project = (d: DownloadObject, selection: Selection) => d.project(selection, { now: NOW });
  const hrefsOf = (html: string): string[] => [...html.matchAll(/href="\.\/([^"]*)"/g)].map((it) => it[1]);
  const allPosts = new Set(['p1', 'p2', 'p3']);

  test('selectAll は全投稿・全拡張子・カバーを選ぶ', () => {
    const selection = build().selectAll();
    expect([...selection.postIds].sort()).toEqual(['p1', 'p2', 'p3']);
    // 拡張子は正規化されるので .JPG は .jpg になる
    expect([...selection.extensions].sort()).toEqual(['.jpg', '.pdf', '.png']);
    expect(selection.includeCover).toBe(true);
    expect(selection.includeBody).toBe(true);
  });

  test('入力を変更しない', () => {
    const d = build();
    const before = d.stringify({ now: NOW });
    project(d, { postIds: new Set(['p1']), extensions: new Set(['.png']), includeCover: false });
    expect(d.stringify({ now: NOW })).toBe(before);
  });

  test('同じ入力と Selection に対して決定的かつ冪等', () => {
    const d = build();
    const selection: Selection = { postIds: new Set(['p1']), extensions: new Set(['.png']), includeCover: true };
    expect(JSON.stringify(project(d, selection))).toBe(JSON.stringify(project(d, selection)));
  });

  test('全件選択の archive 名は選択前と同じ', () => {
    const json = project(build(), build().selectAll());
    expect(json.posts.map((it) => it.encodedName)).toEqual(['post_3', 'post_2', 'post_1']);
    expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(['a_1.png', 'a_2.JPG', 'a_3.pdf']);
  });

  describe('選択で間引いても archive path を再採番しない', () => {
    test.each([
      ['先頭', ['.jpg', '.pdf'], ['a_2.JPG', 'a_3.pdf']],
      ['中間', ['.png', '.pdf'], ['a_1.png', 'a_3.pdf']],
      ['末尾', ['.png', '.jpg'], ['a_1.png', 'a_2.JPG']],
    ] as [
      string,
      string[],
      string[],
    ][])('同名ファイルの%sを除外しても、残った対象の名前と HTML の参照が変わらない', (_label, extensions, expected) => {
      const json = project(build(), {
        postIds: allPosts,
        extensions: new Set(extensions),
        includeCover: false,
      });
      expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(expected);
      expect(hrefsOf(json.posts[0].htmlText)).toEqual(expected);
    });

    test.each([
      ['先頭', ['p2', 'p3'], ['post_2', 'post_1']],
      ['中間', ['p1', 'p3'], ['post_3', 'post_1']],
      ['末尾', ['p1', 'p2'], ['post_3', 'post_2']],
    ] as [
      string,
      string[],
      string[],
    ][])('同名投稿の%sを除外しても、残った投稿のディレクトリ名が変わらない', (_label, postIds, expected) => {
      const json = project(build(), {
        postIds: new Set(postIds),
        extensions: new Set(['.png', '.jpg', '.pdf']),
        includeCover: true,
      });
      expect(json.posts.map((it) => it.encodedName)).toEqual(expected);
    });
  });

  test('拡張子の比較は大文字小文字を無視する', () => {
    const json = project(build(), { postIds: allPosts, extensions: new Set(['.jpg']), includeCover: false });
    // .JPG で登録したアセットも .jpg の選択に含まれる
    expect(json.posts[0].files.map((it) => it.encodedName)).toEqual(['a_2.JPG']);
  });

  test('拡張子の選択はカバーには適用しない', () => {
    const json = project(build(), { postIds: allPosts, extensions: new Set(['.pdf']), includeCover: true });
    expect(json.posts[0].cover?.name).toBe('cover.png');
  });

  test('カバートグルを切るとカバーが出ない', () => {
    const json = project(build(), { postIds: allPosts, extensions: new Set(['.pdf']), includeCover: false });
    expect(json.posts[0].cover).toBeUndefined();
  });

  test('投稿本文を外すと本文を保存対象外として manifest に記録する', () => {
    const json = project(build(), {
      postIds: new Set(['p1']),
      extensions: new Set(['.png']),
      includeCover: false,
      includeBody: false,
    });
    expect(json.posts[0].bodyIncluded).toBe(false);
    expect(json.manifest.selection.includeBody).toBe(false);
  });

  test('postCount は選択投稿数、fileCount は選択された post.files の数 (カバーを含めない)', () => {
    const json = project(build(), { postIds: new Set(['p1']), extensions: new Set(['.pdf']), includeCover: true });
    expect(json.postCount).toBe(1);
    expect(json.fileCount).toBe(1);
  });

  test('root の tags を選択後の投稿から再計算する', () => {
    const d = build();
    d.setTags(['tagA', 'tagB', 'tagC']);
    const json = d.project(
      { postIds: new Set(['p2']), extensions: new Set(['.png']), includeCover: true },
      { now: NOW },
    );
    expect(json.tags).toEqual(['tagB']);
  });

  describe('除外されたアセットのプレースホルダー', () => {
    const excluded = () =>
      project(build(), { postIds: new Set(['p1']), extensions: new Set(['.png']), includeCover: false });

    test('カードごと置き換わり、除外した対象への参照が残らない', () => {
      const html = excluded().posts[0].htmlText;
      expect(html).toContain('選択条件により除外しました');
      expect(hrefsOf(html)).toEqual(['a_1.png']);
      // src でも参照しないこと (画像カードは href だけ潰しても src が残る)
      expect(html).not.toContain('a_3.pdf');
      expect(html).not.toContain('cover.png');
    });

    test('元のファイル名と種別を残す', () => {
      const html = excluded().posts[0].htmlText;
      expect(html).toContain('画像: a.JPG');
      expect(html).toContain('添付ファイル: a.pdf');
    });

    test('「取得に失敗した」とは別の文言にする', () => {
      expect(excluded().posts[0].htmlText).not.toContain('ダウンロードに失敗');
    });

    test('残った対象のカードはそのまま描かれる', () => {
      expect(excluded().posts[0].htmlText).toContain('<img class="card-img-top" src="./a_1.png"');
    });
  });

  describe('download-manifest.json', () => {
    const manifestOf = () =>
      project(build(), { postIds: new Set(['p1']), extensions: new Set(['.png']), includeCover: false }).manifest;

    test('選択条件と、含めた / 除外した対象を記録する', () => {
      const m = manifestOf();
      expect(m.schemaVersion).toBe(1);
      expect(m.creatorId).toBe('creator');
      expect(m.generatedAt).toBe('2026-08-23T00:00:00.000Z');
      expect(m.selection).toEqual({ postIds: ['p1'], extensions: ['.png'], includeCover: false, includeBody: true });
      expect(m.posts).toHaveLength(1);
      expect(m.posts[0].postId).toBe('p1');
      expect(m.posts[0].archiveDirectory).toBe('post_3');
      expect(m.posts[0].included).toEqual([
        { kind: 'image', assetId: 'i1', originalName: 'a', extension: '.png', archiveName: 'a_1.png' },
      ]);
      expect(
        m.posts[0].excluded.map((it) =>
          it.kind === 'cover'
            ? `cover:${it.originalName}${it.extension}`
            : `${it.kind}:${it.assetId}:${it.originalName}${it.extension}`,
        ),
      ).toEqual(['image:i2:a.JPG', 'file:f1:a.pdf', 'cover:cover.png']);
      expect(m.excludedPosts).toEqual([{ postId: 'p2' }, { postId: 'p3' }]);
    });

    // 型でも archiveName を持てないが、生成物にも実際に出ていないことを見る
    test('除外したアセットの記述に archiveName は付けない (ZIP に存在しないため)', () => {
      const excluded = manifestOf().posts[0].excluded as readonly Record<string, unknown>[];
      expect(excluded.every((it) => it.archiveName === undefined)).toBe(true);
    });

    test('URL は残さない', () => {
      const m = manifestOf();
      expect(JSON.stringify(m)).not.toContain('u1');
      expect(JSON.stringify(m)).not.toContain('cover-url');
    });

    test('投稿ごと除外した場合、そのアセットは個別に載せない', () => {
      const m = project(build(), {
        postIds: new Set(['p1']),
        extensions: new Set(['.png', '.jpg', '.pdf']),
        includeCover: true,
      }).manifest;
      expect(m.excludedPosts).toEqual([{ postId: 'p2' }, { postId: 'p3' }]);
      expect(m.posts[0].excluded).toEqual([]);
    });

    test('選択条件を informationText に混ぜない', () => {
      const json = project(build(), {
        postIds: new Set(['p1']),
        extensions: new Set(['.png']),
        includeCover: false,
      });
      expect(json.posts[0].informationText).not.toContain('selection');
    });
  });

  // 投稿を選択から外しても入力の正当性は変わらない。選択された投稿でだけ検査すると、
  // 壊れた入力が選択次第で素通りする
  test('選択されなかった投稿でも、存在しないアセットを参照するカードを例外にする', () => {
    const d = new DownloadObject('creator', utils);
    const post = d.addPost('p1', 'post');
    post.setHtml([{ assetCard: { key: imageKey('missing'), body: [{ assetRef: imageKey('missing') }] } }]);
    expect(() => d.project({ postIds: new Set(), extensions: new Set(), includeCover: false }, { now: NOW })).toThrow(
      'HTML が投稿に存在しないアセットを参照しています: image:missing',
    );
  });

  test('選択されなかった投稿でも allocator の契約を確かめる', () => {
    const broken: ArchivePathAllocator = {
      allocatePostDirectoryNames: (posts) => posts.map((_, index) => `post${index}`),
      allocateAssetPaths: () => ({ files: [] }),
    };
    const d = new DownloadObject('creator', utils, broken);
    const post = d.addPost('p1', 'post');
    post.addFile({ key: imageKey('i1'), name: 'a', extension: 'png', url: 'u1' });
    expect(() => d.project({ postIds: new Set(), extensions: new Set(), includeCover: false }, { now: NOW })).toThrow(
      'allocator が返したアセット数が投稿と一致しません',
    );
  });

  test('返り値の tags を書き換えても入力に逆流しない', () => {
    const d = build();
    const first = project(d, d.selectAll());
    first.posts[0].tags.push('追加');
    expect(project(d, d.selectAll()).posts[0].tags).toEqual(['tagA']);
  });

  test('添付もカバーも 0 件になる選択も通す (許否は利用側の UI が決める)', () => {
    const json = project(build(), { postIds: new Set(['p1']), extensions: new Set(), includeCover: false });
    expect(json.posts[0].files).toEqual([]);
    expect(json.posts[0].cover).toBeUndefined();
    expect(json.fileCount).toBe(0);
  });
});

// ============================================================
// 3. DownloadHelper.isDownloadJsonObj tests
// ============================================================
describe('isDownloadJsonObj', () => {
  const utils = new DownloadUtils();
  const helper = new DownloadHelper(utils);

  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  /**
   * 有効な最小 DownloadJsonObj を生成するヘルパー
   */
  const createValidObj = (): DownloadJsonObj =>
    withManifest({
      posts: [
        {
          postId: 'p1',
          originalName: 'post1',
          encodedName: 'post1',
          informationText: '{}',
          htmlText: '<p>hello</p>',
          bodyIncluded: true,
          files: [
            {
              url: 'https://example.com/file.png',
              originalName: 'file.png',
              encodedName: 'file.png',
            },
          ],
          tags: ['tag1'],
        },
      ],
      id: 'creator-id',
      url: 'https://example.com',
      tags: ['tag1'],
      fileCount: 1,
      postCount: 1,
    });

  test('有効な最小オブジェクト → true', () => {
    expect(helper.isDownloadJsonObj(createValidObj())).toBe(true);
  });

  test('postCount が数値でない → false', () => {
    const obj = { ...createValidObj(), postCount: '1' };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('fileCount が数値でない → false', () => {
    const obj = { ...createValidObj(), fileCount: '1' };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('id が文字列でない → false', () => {
    const obj = { ...createValidObj(), id: 123 };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('url が文字列でない → false', () => {
    const obj = { ...createValidObj(), url: 123 };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('posts が配列でない → false', () => {
    const obj = { ...createValidObj(), posts: 'not-array' };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('tags が配列でない → false', () => {
    const obj = { ...createValidObj(), tags: 'not-array' };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('posts 内の要素が object でない → false', () => {
    const obj = { ...createValidObj(), posts: ['not-object'] };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('files 内に url 不足 → false', () => {
    const obj = createValidObj();
    (obj.posts[0].files[0] as Record<string, unknown>).url = 123;
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('files 内に originalName 不足 → false', () => {
    const obj = createValidObj();
    (obj.posts[0].files[0] as Record<string, unknown>).originalName = 123;
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('files 内に encodedName 不足 → false', () => {
    const obj = createValidObj();
    (obj.posts[0].files[0] as Record<string, unknown>).encodedName = 123;
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  describe('manifest (projection を経た印)', () => {
    /** createValidObj の投稿と 1 対 1 で対応する有効な manifest */
    const validManifest = (): DownloadManifest => createValidObj().manifest;

    test('有効な manifest → true', () => {
      expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest: validManifest() })).toBe(true);
    });

    test('manifest が無い → false (projection を経ていない入力を ZIP にしない)', () => {
      const { manifest: _manifest, ...withoutManifest } = createValidObj();
      expect(helper.isDownloadJsonObj(withoutManifest)).toBe(false);
    });

    test.each([
      ['schemaVersion が違う', { schemaVersion: 2 }],
      ['creatorId が文字列でない', { creatorId: 1 }],
      // 別の収集結果の manifest を貼り付けた入力を通さない
      ['creatorId が id と一致しない', { creatorId: 'another-creator' }],
      ['generatedAt が文字列でない', { generatedAt: 1 }],
      // 永続化する schema なので日時として読めることまで見る
      ['generatedAt が日時として読めない', { generatedAt: 'not-an-iso-date' }],
      ['selection が無い', { selection: undefined }],
      [
        'selection.postIds に文字列でない要素がある',
        { selection: { postIds: [42], extensions: [], includeCover: true } },
      ],
      [
        'selection.extensions に文字列でない要素がある',
        { selection: { postIds: [], extensions: [null], includeCover: true } },
      ],
      ['selection.includeCover が真偽値でない', { selection: { postIds: [], extensions: [], includeCover: 'yes' } }],
      ['posts が配列でない', { posts: {} }],
      ['excludedPosts が配列でない', { excludedPosts: {} }],
      ['excludedPosts の要素に postId が無い', { excludedPosts: [{}] }],
    ])('%s → false', (_label, override) => {
      const obj = { ...createValidObj(), manifest: { ...validManifest(), ...override } };
      expect(helper.isDownloadJsonObj(obj)).toBe(false);
    });

    /** manifest.posts[0] を差し替えた入力を作る */
    const withPost = (override: Record<string, unknown>) => ({
      ...createValidObj(),
      manifest: { ...validManifest(), posts: [{ ...validManifest().posts[0], ...override }] },
    });

    test.each([
      ['postId が無い', { postId: undefined }],
      ['archiveDirectory が投稿の encodedName に無い', { archiveDirectory: 'unknown' }],
      ['included が配列でない', { included: {} }],
      [
        'included の要素に archiveName が無い',
        { included: [{ kind: 'image', assetId: 'i1', originalName: 'f', extension: '.png' }] },
      ],
      [
        'excluded の要素に archiveName がある',
        { excluded: [{ kind: 'cover', originalName: 'c', extension: '.png', archiveName: 'c.png' }] },
      ],
      ['kind が既知の値でない', { excluded: [{ kind: 'audio', assetId: 'a1', originalName: 'c', extension: '.mp3' }] }],
      [
        'cover なのに assetId を持つ',
        { excluded: [{ kind: 'cover', assetId: 'x', originalName: 'c', extension: '.png' }] },
      ],
      ['cover 以外なのに assetId を持たない', { excluded: [{ kind: 'image', originalName: 'c', extension: '.png' }] }],
    ])('posts の %s → false', (_label, override) => {
      expect(helper.isDownloadJsonObj(withPost(override))).toBe(false);
    });

    // 形だけ整った manifest を付けただけの入力を通すと、projection を経ていないオブジェクトが
    // ZIP に流れる。「含めた」と主張するアセットが実際の対象と一致することまで見る
    test('included が JSON の files と対応しない (空) → false', () => {
      const manifest = validManifest();
      const posts = [{ ...manifest.posts[0], included: [] }];
      expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest: { ...manifest, posts } })).toBe(false);
    });

    test('included の archiveName が JSON の encodedName と違う → false', () => {
      const manifest = validManifest();
      const included = [{ ...manifest.posts[0].included[0], archiveName: 'other.png' }];
      const posts = [{ ...manifest.posts[0], included }];
      expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest: { ...manifest, posts } })).toBe(false);
    });

    test('included の originalName が JSON と違う → false', () => {
      const manifest = validManifest();
      const included = [{ ...manifest.posts[0].included[0], originalName: 'other' }];
      const posts = [{ ...manifest.posts[0], included }];
      expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest: { ...manifest, posts } })).toBe(false);
    });

    test('カバーが無い投稿に included の cover がある → false', () => {
      const manifest = validManifest();
      const included = [
        ...manifest.posts[0].included,
        { kind: 'cover' as const, originalName: 'cover', extension: '', archiveName: 'cover.png' },
      ];
      const posts = [{ ...manifest.posts[0], included }];
      expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest: { ...manifest, posts } })).toBe(false);
    });

    test('同じアセットが included と excluded の両方にある → false', () => {
      const manifest = validManifest();
      const asset = manifest.posts[0].included[0];
      const posts = [{ ...manifest.posts[0], excluded: [{ ...asset, archiveName: undefined }] }];
      expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest: { ...manifest, posts } })).toBe(false);
    });

    test('manifest.posts の順序が JSON の投稿と食い違う → false', () => {
      // 集合として含まれていても、収集順で対応していなければ通さない
      const obj = createValidObj();
      const twoPosts = { ...obj, posts: [obj.posts[0], { ...obj.posts[0], encodedName: 'post2' }] };
      const manifest = {
        ...obj.manifest,
        posts: [
          { ...obj.manifest.posts[0], archiveDirectory: 'post2' },
          { ...obj.manifest.posts[0], archiveDirectory: 'post2' },
        ],
      };
      expect(helper.isDownloadJsonObj({ ...twoPosts, manifest })).toBe(false);
    });

    describe('selection と内容の整合', () => {
      /** manifest の一部を差し替えた入力を作る */
      const withManifestOverride = (override: Record<string, unknown>) => ({
        ...createValidObj(),
        manifest: { ...validManifest(), ...override },
      });

      test('出力に載っている投稿が selection.postIds に無い → false', () => {
        const selection = { ...validManifest().selection, postIds: [] };
        expect(helper.isDownloadJsonObj(withManifestOverride({ selection }))).toBe(false);
      });

      test('excludedPosts の投稿が selection.postIds に含まれる → false', () => {
        const excludedPosts = [{ postId: validManifest().selection.postIds[0] }];
        expect(helper.isDownloadJsonObj(withManifestOverride({ excludedPosts }))).toBe(false);
      });

      test('included の拡張子が selection.extensions に無い → false', () => {
        const selection = { ...validManifest().selection, extensions: ['.other'] };
        expect(helper.isDownloadJsonObj(withManifestOverride({ selection }))).toBe(false);
      });

      test('excluded の拡張子が selection.extensions に含まれる → false', () => {
        const manifest = validManifest();
        const excluded = [{ kind: 'file' as const, assetId: 'x', originalName: 'z', extension: '' }];
        const posts = [{ ...manifest.posts[0], excluded }];
        expect(helper.isDownloadJsonObj(withManifestOverride({ posts }))).toBe(false);
      });

      test('includeCover が false なのに included に cover がある → false', () => {
        const selection = { ...validManifest().selection, includeCover: false };
        const manifest = validManifest();
        const included = [
          ...manifest.posts[0].included,
          { kind: 'cover' as const, originalName: 'cover', extension: '', archiveName: 'cover.png' },
        ];
        expect(
          helper.isDownloadJsonObj(withManifestOverride({ selection, posts: [{ ...manifest.posts[0], included }] })),
        ).toBe(false);
      });

      test('includeCover が true なのに excluded に cover がある → false', () => {
        const manifest = validManifest();
        const excluded = [{ kind: 'cover' as const, originalName: 'cover', extension: '' }];
        expect(helper.isDownloadJsonObj(withManifestOverride({ posts: [{ ...manifest.posts[0], excluded }] }))).toBe(
          false,
        );
      });

      test.each([
        ['postCount', { postCount: 99 }],
        ['fileCount', { fileCount: 99 }],
      ])('%s が JSON の実件数と合わない → false', (_label, override) => {
        expect(helper.isDownloadJsonObj({ ...createValidObj(), ...override })).toBe(false);
      });
    });

    describe('不正な入力でも例外を投げない (型ガードとして成立させる)', () => {
      test.each([
        ['cover が null', { cover: null }],
        ['files に null が入る', { files: [null] }],
        ['files が配列でない', { files: 'x' }],
      ])('%s → 例外ではなく false', (_label, override) => {
        const base = createValidObj();
        const obj = { ...base, posts: [{ ...base.posts[0], ...override }] };
        expect(() => helper.isDownloadJsonObj(obj)).not.toThrow();
        expect(helper.isDownloadJsonObj(obj)).toBe(false);
      });
    });

    describe('疎配列・細工した配列', () => {
      // every / some / reduce は hole を飛ばすので、疎配列はどんな述語でも通ってしまう
      test('manifest.posts が疎配列 → 例外ではなく false', () => {
        const manifest = { ...validManifest(), posts: new Array(validManifest().posts.length) };
        const obj = { ...createValidObj(), manifest };
        expect(() => helper.isDownloadJsonObj(obj)).not.toThrow();
        expect(helper.isDownloadJsonObj(obj)).toBe(false);
      });

      test('included が疎配列 → 例外ではなく false', () => {
        const manifest = validManifest();
        const posts = [{ ...manifest.posts[0], included: new Array(1) }];
        const obj = { ...createValidObj(), manifest: { ...manifest, posts } };
        expect(() => helper.isDownloadJsonObj(obj)).not.toThrow();
        expect(helper.isDownloadJsonObj(obj)).toBe(false);
      });

      test('selection.postIds が疎配列 → false', () => {
        const selection = { ...validManifest().selection, postIds: new Array(1) };
        expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest: { ...validManifest(), selection } })).toBe(
          false,
        );
      });

      test('selection.postIds の iterator が例外を投げる → 例外ではなく false', () => {
        const postIds = Object.assign(['p1'], {
          [Symbol.iterator]() {
            throw new Error('hostile iterator');
          },
        });
        const selection = { ...validManifest().selection, postIds };
        const obj = { ...createValidObj(), manifest: { ...validManifest(), selection } };
        expect(() => helper.isDownloadJsonObj(obj)).not.toThrow();
      });

      test('excludedPosts が疎配列 → false', () => {
        const manifest = { ...validManifest(), excludedPosts: new Array(1) };
        expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest })).toBe(false);
      });
    });

    // 検証できる範囲の境界を固定する。DownloadJsonObj 側に対応する値が無いので、
    // manifest にしか現れない情報は実際の投稿・アセットと結び付いていることを確かめられない
    describe('検証できないもの (境界)', () => {
      /** 投稿 2 件の有効なオブジェクト (createValidObj は 1 件しか作らない) */
      const twoPosts = (): DownloadJsonObj => {
        const base = createValidObj();
        return withManifest({
          ...base,
          posts: [base.posts[0], { ...base.posts[0], postId: 'p2', encodedName: 'post2' }],
          postCount: 2,
          fileCount: 2,
        });
      };

      test('投稿間で postId を入れ替えると拒否する', () => {
        const base = twoPosts();
        const [first, second] = base.manifest.posts;
        expect(second).toBeDefined();
        const posts = [
          { ...first, postId: second.postId },
          { ...second, postId: first.postId },
        ];
        expect(posts[0].postId).not.toBe(first.postId);
        expect(helper.isDownloadJsonObj({ ...base, manifest: { ...base.manifest, posts } })).toBe(false);
      });

      test('included アセットの assetId を変えても通る', () => {
        const base = createValidObj();
        const post = base.manifest.posts[0];
        const included = post.included.map((it) => (it.kind === 'cover' ? it : { ...it, assetId: 'rewritten' }));
        const posts = [{ ...post, included }, ...base.manifest.posts.slice(1)];
        expect(helper.isDownloadJsonObj({ ...base, manifest: { ...base.manifest, posts } })).toBe(true);
      });

      // 除外されたアセットは ZIP にも JSON にも現れないので、記録と突き合わせる相手が無い
      test('excluded を空にしても通る (網羅性を確かめられない)', () => {
        const base = createValidObj();
        const withExcluded = {
          ...base.manifest.posts[0],
          excluded: [{ kind: 'file' as const, assetId: 'x1', originalName: 'z', extension: '.zip' }],
        };
        const objWith = { ...base, manifest: { ...base.manifest, posts: [withExcluded] } };
        expect(helper.isDownloadJsonObj(objWith)).toBe(true);
        // 同じ入力から excluded を消しても通る
        const objWithout = { ...base, manifest: { ...base.manifest, posts: [{ ...withExcluded, excluded: [] }] } };
        expect(helper.isDownloadJsonObj(objWithout)).toBe(true);
      });

      test('実在しないアセットを excluded に足しても通る (実在性を確かめられない)', () => {
        const base = createValidObj();
        const posts = [
          {
            ...base.manifest.posts[0],
            excluded: [{ kind: 'file' as const, assetId: 'never-existed', originalName: '架空', extension: '.zip' }],
          },
        ];
        expect(helper.isDownloadJsonObj({ ...base, manifest: { ...base.manifest, posts } })).toBe(true);
      });

      test('カバーの originalName を変えても通る (JSON 側に対応する値が無い)', () => {
        const base = withManifest({
          ...createValidObj(),
          posts: [{ ...createValidObj().posts[0], cover: { url: 'https://example.com/c.png', name: 'cover.png' } }],
        });
        const post = base.manifest.posts[0];
        const included = post.included.map((it) => (it.kind === 'cover' ? { ...it, originalName: '別名' } : it));
        const posts = [{ ...post, included }];
        expect(helper.isDownloadJsonObj({ ...base, manifest: { ...base.manifest, posts } })).toBe(true);
      });
    });

    test('manifest の投稿数が JSON の投稿数と合わない → false', () => {
      const manifest = { ...validManifest(), posts: [] };
      expect(helper.isDownloadJsonObj({ ...createValidObj(), manifest })).toBe(false);
    });
  });

  test.each([['tags の要素が文字列でない', { tags: [1] }]])('%s → false', (_label, override) => {
    expect(helper.isDownloadJsonObj({ ...createValidObj(), ...override })).toBe(false);
  });

  // originalName / tags は escapeHtml や JSON.stringify に渡るので、文字列でないと ZIP 生成中に落ちる
  test.each([
    ['originalName が文字列でない', { originalName: 1 }],
    ['tags の要素が文字列でない', { tags: [1] }],
  ])('posts の %s → false', (_label, override) => {
    const base = createValidObj();
    const obj = { ...base, posts: [{ ...base.posts[0], ...override }] };
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('cover が undefined → true (省略可)', () => {
    const obj = createValidObj();
    obj.posts[0].cover = undefined;
    expect(helper.isDownloadJsonObj(obj)).toBe(true);
  });

  test('publishedDatetime に文字列 → true', () => {
    const obj = createValidObj();
    obj.posts[0].publishedDatetime = '2024-01-01T00:00:00Z';
    expect(helper.isDownloadJsonObj(obj)).toBe(true);
  });

  test('publishedDatetime が undefined → true (省略可)', () => {
    const obj = createValidObj();
    obj.posts[0].publishedDatetime = undefined;
    expect(helper.isDownloadJsonObj(obj)).toBe(true);
  });

  test('publishedDatetime が文字列でない → false', () => {
    const obj = createValidObj();
    (obj.posts[0] as Record<string, unknown>).publishedDatetime = 12345;
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('cover が不正な型 (文字列) → false', () => {
    const obj = createValidObj();
    (obj.posts[0] as Record<string, unknown>).cover = 'not-object';
    expect(helper.isDownloadJsonObj(obj)).toBe(false);
  });

  test('null 入力 → false', () => {
    expect(helper.isDownloadJsonObj(null)).toBe(false);
  });

  test('空オブジェクト → false', () => {
    expect(helper.isDownloadJsonObj({})).toBe(false);
  });
});

// ============================================================
// 4. DownloadHelper.downloadZip tests (ValerianDillon/download-helper#14, 構造レベル)
// ============================================================
/** ZIP のヘッダに書かれる、その日の 0 時の DOS 形式の日時 (APPNOTE 4.4.6) */
const dosMidnight = (year: number, month: number, day: number) => ({
  time: 0,
  dosDate: ((year - 1980) << 9) | (month << 5) | day,
});

describe('DownloadHelper.downloadZip', () => {
  // メディアはモックから返るため、添付ごとの負荷軽減用の待機を省く。
  const utils = Object.assign(new DownloadUtils(), { sleep: async () => {} });
  const helper = new DownloadHelper(utils);

  /**
   * FileSystemWritableFileStream のモック
   */
  class MockWritableStream {
    chunks: Uint8Array[] = [];
    closed = false;
    aborted = false;
    abortReason: unknown;

    async write(data: Uint8Array): Promise<void> {
      this.chunks.push(new Uint8Array(data));
    }

    async close(): Promise<void> {
      this.closed = true;
    }

    async abort(reason?: unknown): Promise<void> {
      this.aborted = true;
      this.abortReason = reason;
    }

    toBuffer(): Uint8Array {
      const totalLength = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const result = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of this.chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
      }
      return result;
    }
  }

  function readUint32(buf: Uint8Array, offset: number): number {
    return new DataView(buf.buffer, buf.byteOffset).getUint32(offset, true);
  }

  function readUint16(buf: Uint8Array, offset: number): number {
    return new DataView(buf.buffer, buf.byteOffset).getUint16(offset, true);
  }

  type CdEntry = {
    name: string;
    externalAttr: number;
    dosTime: number;
    dosDate: number;
    compressedSize: number;
    localHeaderOffset: number;
  };

  /**
   * central directory の走査結果。
   * entries は central directory に格納された順 (= addFile/addDirectory の呼び出し順) の実エントリ列で、
   * 同名エントリが複数あってもそのまま残る。byName はそこから作った名前引きの Map で、
   * 同名エントリがあれば後勝ちで 1 件に潰れる (存在確認・フィールド参照用の利便のため用意しているだけで、
   * 「エントリ数」や「重複がないこと」の検証には entries を使うこと)。
   */
  type ParsedCentralDirectory = { entries: CdEntry[]; byName: Map<string, CdEntry> };

  /**
   * central directory を先頭から走査し、エントリ列 (格納順) と名前引き Map を返す
   */
  function parseCentralDirectory(buf: Uint8Array): ParsedCentralDirectory {
    const eocdOffset = buf.length - 22;
    const cdOffset = readUint32(buf, eocdOffset + 16);
    const totalEntries = readUint16(buf, eocdOffset + 10);
    const entries: CdEntry[] = [];
    let pos = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      const nameLen = readUint16(buf, pos + 28);
      const extraLen = readUint16(buf, pos + 30);
      const commentLen = readUint16(buf, pos + 32);
      const name = new TextDecoder().decode(buf.slice(pos + 46, pos + 46 + nameLen));
      entries.push({
        name,
        externalAttr: readUint32(buf, pos + 38),
        dosTime: readUint16(buf, pos + 12),
        dosDate: readUint16(buf, pos + 14),
        compressedSize: readUint32(buf, pos + 20),
        localHeaderOffset: readUint32(buf, pos + 42),
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    const byName = new Map<string, CdEntry>();
    for (const entry of entries) {
      byName.set(entry.name, entry);
    }
    return { entries, byName };
  }

  /** 無圧縮で格納されたエントリの内容を UTF-8 文字列として読む。 */
  function readStoredTextEntry(buf: Uint8Array, name: string): string {
    const entry = parseCentralDirectory(buf).byName.get(name);
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error(`テスト対象の ZIP エントリがありません: ${name}`);
    const nameLength = readUint16(buf, entry.localHeaderOffset + 26);
    const extraLength = readUint16(buf, entry.localHeaderOffset + 28);
    const start = entry.localHeaderOffset + 30 + nameLength + extraLength;
    return new TextDecoder().decode(buf.slice(start, start + entry.compressedSize));
  }

  /**
   * 有効な最小 DownloadJsonObj (投稿 2 件) を生成するヘルパー
   */
  function createValidObj(overrides?: Partial<DownloadJsonObj>): DownloadJsonObj {
    return withManifest({
      posts: [
        {
          postId: 'p1',
          originalName: 'post1',
          encodedName: 'post1',
          informationText: '{}',
          htmlText: '<p>hello</p>',
          bodyIncluded: true,
          files: [{ url: 'https://example.com/a.png', originalName: 'a.png', encodedName: 'a.png' }],
          tags: [],
          publishedDatetime: '2024-01-01T00:00:00Z',
        },
        {
          postId: 'p2',
          originalName: 'post2',
          encodedName: 'post2',
          informationText: '{}',
          htmlText: '<p>world</p>',
          bodyIncluded: true,
          files: [{ url: 'https://example.com/b.png', originalName: 'b.png', encodedName: 'b.png' }],
          tags: [],
          publishedDatetime: '2024-06-15T00:00:00Z',
        },
      ],
      id: 'creator-id',
      url: 'https://example.com',
      tags: [],
      fileCount: 2,
      postCount: 2,
      ...overrides,
    });
  }

  /**
   * handle / fetchFile を注入して downloadZip を実行し、書き込まれた ZIP のバイト列を返す
   * fetchFile 省略時は常にダミー Blob を返す (全ファイル取得成功)
   */
  async function runDownloadZip(
    downloadObj: unknown,
    optionsOverride?: Partial<DownloadZipOptions>,
    helperOverride?: DownloadHelper,
  ): Promise<Uint8Array> {
    const mock = new MockWritableStream();
    const handle = {
      async createWritable() {
        return mock as unknown as FileSystemWritableFileStream;
      },
    };
    const fetchFile = async () => new Blob([new Uint8Array([1, 2, 3])]);
    await (helperOverride ?? helper).downloadZip(
      downloadObj,
      () => {},
      () => {},
      () => {},
      {
        handle: handle as unknown as FileSystemFileHandle,
        fetchFile,
        ...optionsOverride,
      },
    );
    return mock.toBuffer();
  }

  describe('入力検証 (handle 取得前に例外)', () => {
    let originalPicker: unknown;
    let pickerCalled: boolean;
    let createWritableCalled: boolean;

    beforeEach(() => {
      pickerCalled = false;
      createWritableCalled = false;
      originalPicker = (globalThis as Record<string, unknown>).showSaveFilePicker;
      (globalThis as Record<string, unknown>).showSaveFilePicker = async () => {
        pickerCalled = true;
        return {
          async createWritable() {
            createWritableCalled = true;
            return new MockWritableStream() as unknown as FileSystemWritableFileStream;
          },
        };
      };
    });

    afterEach(() => {
      (globalThis as Record<string, unknown>).showSaveFilePicker = originalPicker;
    });

    /**
     * options.handle を渡さずに実行し、例外が投げられ、
     * showSaveFilePicker / createWritable のどちらも呼ばれていないことを検証する
     */
    async function expectValidationError(downloadObj: unknown, reason: string): Promise<void> {
      await expect(
        helper.downloadZip(
          downloadObj,
          () => {},
          () => {},
          () => {},
          { fetchFile: async () => null },
        ),
      ).rejects.toThrow(reason);
      expect(pickerCalled).toBe(false);
      expect(createWritableCalled).toBe(false);
    }

    /**
     * 名前だけを書き換えた入力が、名前の検査で落ちることを検証する。
     * manifest は名前と 1 対 1 で突き合わされるので、作り直さないとその食い違いで先に落ち、名前の検査まで届かない
     */
    const expectInvalidName = (obj: DownloadJsonObj, reason = '不正な値です') =>
      expectValidationError({ ...obj, manifest: { ...testManifest(obj.posts), creatorId: obj.id } }, reason);

    test('id が空文字列 → 例外', async () => {
      await expectInvalidName(createValidObj({ id: '' }));
    });

    test('id が空白のみ (encode 後に空になる) → 例外', async () => {
      await expectInvalidName(createValidObj({ id: '   ' }));
    });

    test('id が "." → 例外', async () => {
      await expectInvalidName(createValidObj({ id: '.' }));
    });

    test('id が ".." → 例外', async () => {
      await expectInvalidName(createValidObj({ id: '..' }));
    });

    test('post.encodedName が未定義 → 例外', async () => {
      const obj = createValidObj();
      (obj.posts[0] as Record<string, unknown>).encodedName = undefined;
      await expectValidationError(obj, '型が不正');
    });

    test('post.encodedName が非文字列 → 例外', async () => {
      const obj = createValidObj();
      (obj.posts[0] as Record<string, unknown>).encodedName = 123;
      await expectValidationError(obj, '型が不正');
    });

    test('post.encodedName が空文字列 → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = '';
      await expectInvalidName(obj);
    });

    test('post.encodedName が "/" を含む → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = 'a/b';
      await expectInvalidName(obj);
    });

    test('post.encodedName が "\\" を含む → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = 'a\\b';
      await expectInvalidName(obj);
    });

    test('post.encodedName が ":" を含む → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = 'a:b';
      await expectInvalidName(obj);
    });

    test('post.encodedName が "." → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = '.';
      await expectInvalidName(obj);
    });

    test('post.encodedName が ".." → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = '..';
      await expectInvalidName(obj);
    });

    test('post.encodedName が重複 → 例外', async () => {
      const obj = createValidObj();
      obj.posts[1].encodedName = obj.posts[0].encodedName;
      await expectInvalidName(obj, '重複しています');
    });

    test('post.cover.name が空文字列 → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].cover = { url: 'https://example.com/c.png', name: '' };
      await expectInvalidName(obj);
    });

    test('post.cover.name が "." → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].cover = { url: 'https://example.com/c.png', name: '.' };
      await expectInvalidName(obj);
    });

    test('post.cover.name が ".." → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].cover = { url: 'https://example.com/c.png', name: '..' };
      await expectInvalidName(obj);
    });

    test('file.encodedName が空文字列 → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].files[0].encodedName = '';
      await expectInvalidName(obj);
    });

    test('file.encodedName が "." → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].files[0].encodedName = '.';
      await expectInvalidName(obj);
    });

    test('file.encodedName が ".." → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].files[0].encodedName = '..';
      await expectInvalidName(obj);
    });

    // cover.name / file.encodedName にも encodedId / post.encodedName と同じセグメント検証を適用する (ValerianDillon/download-helper#17)。
    // ファイル名は 1 セグメント前提のため "/" を含む名前 (パストラバーサル / drive letter / backslash 区切り) も拒否する。
    const traversalNames = ['../../../outside.txt', '..\\..\\outside.txt', 'C:/outside.txt', 'a/../b', './x'];

    test.each(traversalNames)('post.cover.name が %s → 例外', async (name) => {
      const obj = createValidObj();
      obj.posts[0].cover = { url: 'https://example.com/c.png', name };
      await expectInvalidName(obj);
    });

    test.each(traversalNames)('file.encodedName が %s → 例外', async (name) => {
      const obj = createValidObj();
      obj.posts[0].files[0].encodedName = name;
      await expectInvalidName(obj);
    });

    // Windows 互換の末尾空白・ピリオド正規化 (ValerianDillon/download-helper#17 フォローアップ)。Win32 系の展開実装は末尾の空白・
    // ピリオドを取り除いてから解釈するため、取り除いた結果が空 / "." / ".." になるセグメントも
    // 完全一致の "." / ".." チェックだけでは検出できず、拒否が必要。
    const winNormalizedNames = ['.. ', '...', '. .', '   '];

    test.each(winNormalizedNames)('post.encodedName が %s (Win32 正規化で "." "..") → 例外', async (name) => {
      const obj = createValidObj();
      obj.posts[0].encodedName = name;
      await expectInvalidName(obj);
    });

    test.each(winNormalizedNames)('post.cover.name が %s (Win32 正規化で "." "..") → 例外', async (name) => {
      const obj = createValidObj();
      obj.posts[0].cover = { url: 'https://example.com/c.png', name };
      await expectInvalidName(obj);
    });

    test.each(winNormalizedNames)('file.encodedName が %s (Win32 正規化で "." "..") → 例外', async (name) => {
      const obj = createValidObj();
      obj.posts[0].files[0].encodedName = name;
      await expectInvalidName(obj);
    });

    // 取り除いた結果が名前として残るなら、展開先の外には出ないので拒否しない
    test('末尾に空白やピリオドがあるだけの名前は通る', () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = 'post1. ';
      obj.posts[0].cover = { url: 'https://example.com/c.png', name: 'cover.' };
      obj.posts[0].files[0].encodedName = 'a. ';
      expect(() => helper.preflight(withManifest(obj))).not.toThrow();
    });

    test('id が "..." (ピリオドのみ。encodeFileName の trim は空白しか取り除かない) → 例外', async () => {
      await expectInvalidName(createValidObj({ id: '...' }));
    });

    test('post.encodedName に制御文字 (タブ) を含む → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].encodedName = `post${String.fromCharCode(9)}1`;
      await expectInvalidName(obj);
    });

    test('file.encodedName に制御文字 (NUL) を含む → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].files[0].encodedName = `a${String.fromCharCode(0)}b.png`;
      await expectInvalidName(obj);
    });

    test('file.encodedName に制御文字 (DEL) を含む → 例外', async () => {
      const obj = createValidObj();
      obj.posts[0].files[0].encodedName = `a${String.fromCharCode(0x7f)}b.png`;
      await expectInvalidName(obj);
    });
  });

  describe('構造 (ディレクトリエントリの配置と日時)', () => {
    test('投稿ごとにディレクトリエントリがちょうど 1 件書かれ、配下ファイルより前に配置される', async () => {
      const obj = createValidObj();
      const buf = await runDownloadZip(obj);
      const cd = parseCentralDirectory(buf);
      const names = cd.entries.map((e) => e.name);

      for (const post of obj.posts) {
        const dirName = `creator-id/${post.encodedName}/`;
        const dirIdx = names.indexOf(dirName);
        expect(dirIdx).toBeGreaterThanOrEqual(0);
        expect(names.filter((n) => n === dirName).length).toBe(1);

        const childIdx = names.findIndex((n) => n !== dirName && n.startsWith(dirName));
        expect(childIdx).toBeGreaterThan(dirIdx);
      }
    });

    test.each([
      'index.html',
      'download-manifest.json',
      'INDEX.HTML',
      'index.html.',
      'DOWNLOAD-MANIFEST.JSON',
      'download-manifest.json ',
    ])('投稿ディレクトリ名がルートの予約名 %s と衝突する → 例外', async (reserved) => {
      // 同じパスがファイルとディレクトリの両方になり、展開できない ZIP になる
      const base = createValidObj();
      const obj: DownloadJsonObj = {
        ...base,
        posts: [{ ...base.posts[0], encodedName: reserved }, ...base.posts.slice(1)],
        manifest: {
          ...base.manifest,
          posts: [{ ...base.manifest.posts[0], archiveDirectory: reserved }, ...base.manifest.posts.slice(1)],
        },
      };
      await expect(runDownloadZip(obj)).rejects.toThrow('ルートの予約名と衝突');
    });

    // 検証は必須フィールドしか見ないので、未知のプロパティを付けた manifest も入力としては通る。
    // それをそのまま直列化すると URL を持たせた入力が ZIP に残ってしまう
    test('manifest の未知プロパティは ZIP に書き出されない', async () => {
      const base = createValidObj();
      const manifest = {
        ...base.manifest,
        unexpectedUrl: 'https://leak.example/root',
        posts: base.manifest.posts.map((post) => ({
          ...post,
          included: post.included.map((it) => ({ ...it, url: 'https://leak.example/asset' })),
        })),
      } as unknown as DownloadManifest;
      const obj = { ...base, manifest };
      // 入力としては受理される (未知プロパティは拒否しない)
      expect(helper.isDownloadJsonObj(obj)).toBe(true);
      const text = new TextDecoder().decode(await runDownloadZip(obj));
      expect(text).not.toContain('leak.example');
      // 既知のフィールドは書かれている
      expect(text).toContain('"schemaVersion": 1');
    });

    // 入力配列の map / iterator を呼ぶと、Array の派生クラスで写し先に細工を混ぜられる
    test('manifest の配列が map を差し替えた派生クラスでも、書き出しは素の値になる', async () => {
      class HostileArray<T> extends Array<T> {
        override map<U>(_fn: (value: T, index: number, array: T[]) => U): U[] {
          return [{ leaked: 'https://leak.example/map' } as unknown as U];
        }
      }
      const base = createValidObj();
      const hostile = HostileArray.from(base.manifest.posts) as unknown as DownloadManifest['posts'];
      const obj = { ...base, manifest: { ...base.manifest, posts: hostile } };
      expect(helper.isDownloadJsonObj(obj)).toBe(true);
      const text = new TextDecoder().decode(await runDownloadZip(obj));
      expect(text).not.toContain('leak.example');
      expect(text).toContain('"archiveDirectory"');
    });

    // 書き出しは manifest 本体ではなく、検証したのと同じ写しから読む。
    // 写しを取らずに書き出し時点でもう一度読むと、そこで返された値が ZIP に入ってしまう。
    // 「検証を通った後の読み出しは存在しない」ことを、読むたびに値を変える getter で確かめる
    test('検証を通った後は manifest を読み直さない', async () => {
      const base = createValidObj();
      const validGeneratedAt = '2026-08-23T00:00:00.000Z';
      let reads = 0;
      const manifest = Object.defineProperty({ ...base.manifest }, 'generatedAt', {
        get() {
          reads += 1;
          // 検証と写しの取得までは正しい値を返し、それ以降の読み出しでだけ細工した値を返す
          return reads <= 2 ? validGeneratedAt : ({ toJSON: () => 'https://leak.example/getter' } as unknown as string);
        },
        enumerable: true,
        configurable: true,
      }) as DownloadManifest;
      const text = new TextDecoder().decode(await runDownloadZip({ ...base, manifest }));
      expect(text).not.toContain('leak.example');
      expect(text).toContain(validGeneratedAt);
    });

    // 読むたびに値が変わる manifest は、写しを取った時点で検証に落ちる
    test('検証の途中で値を変える getter がある manifest は ZIP を作らずに落ちる', async () => {
      const base = createValidObj();
      let reads = 0;
      const manifest = Object.defineProperty({ ...base.manifest }, 'generatedAt', {
        get() {
          reads += 1;
          return reads === 1
            ? '2026-08-23T00:00:00.000Z'
            : ({ toJSON: () => 'https://leak.example/getter' } as unknown as string);
        },
        enumerable: true,
        configurable: true,
      }) as DownloadManifest;
      await expect(runDownloadZip({ ...base, manifest })).rejects.toThrow();
    });

    // 投稿ディレクトリ直下にはライブラリが index.html と情報ファイルを必ず書く。
    // 同名のアセットがあると同じパスに 2 エントリ入り、どちらかが失われる
    test.each([
      'index.html',
      'post.json',
      'POST.JSON',
    ])('アセット名が投稿内の予約名 %s と衝突する → 例外', async (reserved) => {
      const base = createValidObj();
      const post = base.posts[0];
      const obj: DownloadJsonObj = {
        ...base,
        posts: [{ ...post, files: [{ ...post.files[0], encodedName: reserved }] }, ...base.posts.slice(1)],
        manifest: {
          ...base.manifest,
          posts: [
            {
              ...base.manifest.posts[0],
              included: [{ ...base.manifest.posts[0].included[0], archiveName: reserved }],
            },
            ...base.manifest.posts.slice(1),
          ],
        },
      };
      await expect(runDownloadZip(obj)).rejects.toThrow('投稿ディレクトリの予約名と衝突');
    });

    test('download-manifest.json が ZIP ルートに書かれる', async () => {
      const obj = createValidObj();
      const buf = await runDownloadZip(obj);
      const names = parseCentralDirectory(buf).entries.map((e) => e.name);
      expect(names).toContain('creator-id/download-manifest.json');
      // 投稿ディレクトリの下ではなくルート直下に置く
      expect(names.filter((n) => n.endsWith('download-manifest.json'))).toEqual(['creator-id/download-manifest.json']);
    });

    test('ルートディレクトリのエントリがルート index.html より前に配置される', async () => {
      const buf = await runDownloadZip(createValidObj());
      const cd = parseCentralDirectory(buf);
      const names = cd.entries.map((e) => e.name);
      const rootDirIdx = names.indexOf('creator-id/');
      const rootHtmlIdx = names.indexOf('creator-id/index.html');
      expect(rootDirIdx).toBe(0);
      expect(rootHtmlIdx).toBeGreaterThan(rootDirIdx);
    });

    test('ルートディレクトリが書かれ、その日時が有効な publishedDatetime の最大値と一致する', async () => {
      const buf = await runDownloadZip(createValidObj());
      const cd = parseCentralDirectory(buf);
      const rootEntry = cd.byName.get('creator-id/');
      expect(rootEntry).toBeDefined();
      // posts の publishedDatetime は 2024-01-01 と 2024-06-15 → 最大値は 2024-06-15
      const expected = dosMidnight(2024, 6, 15);
      expect(rootEntry?.dosTime).toBe(expected.time);
      expect(rootEntry?.dosDate).toBe(expected.dosDate);
    });

    test('ルートディレクトリの日時は、新しい投稿が先に並んでいても最大値になる', async () => {
      const obj = createValidObj();
      [obj.posts[0].publishedDatetime, obj.posts[1].publishedDatetime] = [
        obj.posts[1].publishedDatetime,
        obj.posts[0].publishedDatetime,
      ];
      const rootEntry = parseCentralDirectory(await runDownloadZip(obj)).byName.get('creator-id/');
      expect(rootEntry?.dosDate).toBe(dosMidnight(2024, 6, 15).dosDate);
    });

    test('ルート index.html の日時がルートディレクトリと同じ rootDate (有効な publishedDatetime の最大値) と一致する', async () => {
      const buf = await runDownloadZip(createValidObj());
      const cd = parseCentralDirectory(buf);
      const rootHtmlEntry = cd.byName.get('creator-id/index.html');
      expect(rootHtmlEntry).toBeDefined();
      // posts の publishedDatetime は 2024-01-01 と 2024-06-15 → 最大値は 2024-06-15
      const expected = dosMidnight(2024, 6, 15);
      expect(rootHtmlEntry?.dosTime).toBe(expected.time);
      expect(rootHtmlEntry?.dosDate).toBe(expected.dosDate);
    });

    test('publishedDatetime が有効 / 未指定 / 不正値の 3 ケースで、投稿ディレクトリの日時が期待どおりになる', async () => {
      const obj = createValidObj();
      obj.posts[0].publishedDatetime = '2024-03-01T00:00:00Z';
      obj.posts[1].publishedDatetime = undefined;
      const buf = await runDownloadZip(obj);
      const cd = parseCentralDirectory(buf);

      const expected = dosMidnight(2024, 3, 1);
      expect(cd.byName.get('creator-id/post1/')?.dosTime).toBe(expected.time);
      expect(cd.byName.get('creator-id/post1/')?.dosDate).toBe(expected.dosDate);
      // 未指定 → date なし (DOS 0)
      expect(cd.byName.get('creator-id/post2/')?.dosTime).toBe(0);
      expect(cd.byName.get('creator-id/post2/')?.dosDate).toBe(0);

      const objInvalid = createValidObj();
      objInvalid.posts[0].publishedDatetime = 'not-a-date';
      const buf2 = await runDownloadZip(objInvalid);
      const cd2 = parseCentralDirectory(buf2);
      // 不正値 → date なし (DOS 0)
      expect(cd2.byName.get('creator-id/post1/')?.dosTime).toBe(0);
      expect(cd2.byName.get('creator-id/post1/')?.dosDate).toBe(0);
    });

    test('全投稿の publishedDatetime が無効な場合、ルートディレクトリが date なしになる', async () => {
      const obj = createValidObj();
      obj.posts[0].publishedDatetime = undefined;
      obj.posts[1].publishedDatetime = 'not-a-date';
      const buf = await runDownloadZip(obj);
      const cd = parseCentralDirectory(buf);
      expect(cd.byName.get('creator-id/')?.dosTime).toBe(0);
      expect(cd.byName.get('creator-id/')?.dosDate).toBe(0);
    });

    test('全投稿の publishedDatetime が無効な場合、ルート index.html も date なしになる (rootDate が undefined)', async () => {
      const obj = createValidObj();
      obj.posts[0].publishedDatetime = undefined;
      obj.posts[1].publishedDatetime = 'not-a-date';
      const buf = await runDownloadZip(obj);
      const cd = parseCentralDirectory(buf);
      expect(cd.byName.get('creator-id/index.html')?.dosTime).toBe(0);
      expect(cd.byName.get('creator-id/index.html')?.dosDate).toBe(0);
    });

    test('EOCD のエントリ数が「実際に書かれた非ディレクトリエントリ数 + posts.length + 1」と一致する', async () => {
      const obj = createValidObj();
      const buf = await runDownloadZip(obj);
      const eocdOffset = buf.length - 22;
      const totalEntries = readUint16(buf, eocdOffset + 10);
      const cd = parseCentralDirectory(buf);
      const dirEntryCount = cd.entries.filter((v) => (v.externalAttr & 0x10) !== 0).length;
      const nonDirEntryCount = cd.entries.length - dirEntryCount;
      expect(totalEntries).toBe(nonDirEntryCount + obj.posts.length + 1);
    });

    test('ファイル取得に失敗しても fileCount を基準にせず、実際に書かれたエントリ数でエントリ数の整合式が成り立つ', async () => {
      const obj = createValidObj();
      const mock = new MockWritableStream();
      const handle = {
        async createWritable() {
          return mock as unknown as FileSystemWritableFileStream;
        },
      };
      let call = 0;
      const fetchFile = async () => {
        call++;
        // post1 の唯一のファイル (1 回目の呼び出し) だけ失敗させる
        return call === 1 ? null : new Blob([new Uint8Array([1])]);
      };
      await helper.downloadZip(
        obj,
        () => {},
        () => {},
        () => {},
        {
          handle: handle as unknown as FileSystemFileHandle,
          fetchFile,
        },
      );
      const buf = mock.toBuffer();
      const eocdOffset = buf.length - 22;
      const totalEntries = readUint16(buf, eocdOffset + 10);
      const cd = parseCentralDirectory(buf);
      const dirEntryCount = cd.entries.filter((v) => (v.externalAttr & 0x10) !== 0).length;
      const nonDirEntryCount = cd.entries.length - dirEntryCount;
      expect(totalEntries).toBe(nonDirEntryCount + obj.posts.length + 1);
      // 失敗した post1 のファイルはエントリが作られない一方、post2 のファイルは作られる
      expect(cd.byName.has('creator-id/post1/a.png')).toBe(false);
      expect(cd.byName.has('creator-id/post2/b.png')).toBe(true);
    });
  });

  // ----------------------------------------------------------
  // 処理結果 (ValerianDillon/download-helper#13)
  // 各件数の定義は DownloadZipResult の JSDoc を参照。ここでは加算タイミングをケースごとに確認する。
  // ----------------------------------------------------------
  describe('処理結果 (ValerianDillon/download-helper#13)', () => {
    /**
     * 投稿 2 件、各投稿にカバー 1 件 + 添付 1 件を持つ DownloadJsonObj。
     * カバー / 添付それぞれの成功・失敗・中断を個別に制御しやすいよう、投稿 1 件あたりの
     * カバー・添付を 1 件ずつに絞っている (件数の数え間違いをテスト側で見落としにくくするため)。
     */
    function createObjWithCovers(): DownloadJsonObj {
      return withManifest({
        posts: [
          {
            postId: 'p1',
            originalName: 'post1',
            encodedName: 'post1',
            informationText: '{}',
            htmlText: '<p>1</p>',
            bodyIncluded: true,
            files: [{ url: 'https://example.com/p1-file.png', originalName: 'file.png', encodedName: 'file.png' }],
            tags: [],
            cover: { url: 'https://example.com/p1-cover.png', name: 'cover.png' },
          },
          {
            postId: 'p2',
            originalName: 'post2',
            encodedName: 'post2',
            informationText: '{}',
            htmlText: '<p>2</p>',
            bodyIncluded: true,
            files: [{ url: 'https://example.com/p2-file.png', originalName: 'file.png', encodedName: 'file.png' }],
            tags: [],
            cover: { url: 'https://example.com/p2-cover.png', name: 'cover.png' },
          },
        ],
        id: 'creator-id',
        url: 'https://example.com',
        tags: [],
        fileCount: 2,
        postCount: 2,
      });
    }

    /**
     * handle を注入して downloadZip を実行し、結果を返す (ZIP バイト列は使わないケース向け)
     */
    async function runForResult(
      obj: DownloadJsonObj,
      fetchFile: NonNullable<DownloadZipOptions['fetchFile']>,
      signal?: AbortSignal,
    ): Promise<DownloadZipResult> {
      const mock = new MockWritableStream();
      const handle = {
        async createWritable() {
          return mock as unknown as FileSystemWritableFileStream;
        },
      };
      return helper.downloadZip(
        obj,
        () => {},
        () => {},
        () => {},
        { handle: handle as unknown as FileSystemFileHandle, fetchFile, signal },
      );
    }

    test('全成功時: completedPostCount/totalPostCount が投稿数、writtenFileCount がカバー+添付の成功数、failedFileCount 0、aborted false', async () => {
      const obj = createObjWithCovers();
      const fetchFile = async () => new Blob([new Uint8Array([1])]);
      const result = await runForResult(obj, fetchFile);
      expect(result).toEqual({
        completedPostCount: 2,
        totalPostCount: 2,
        writtenFileCount: 4, // cover x2 + file x2
        failedFileCount: 0,
        aborted: false,
        assets: [
          { postIndex: 0, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
          { postIndex: 0, kind: 'file', archiveName: 'file.png', outcome: 'written' },
          { postIndex: 1, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
          { postIndex: 1, kind: 'file', archiveName: 'file.png', outcome: 'written' },
        ],
      });
    });

    /**
     * 対象単位の結果 (ValerianDillon/download-helper#54)。件数フィールドからは「どれを書けたか」が分からない。
     *
     * 選択された全アセットに対して 1 件ずつ返し、中断で到達しなかったものも `skipped` として残す。
     * 結果が無いことを「保存できていない」の代わりにすると、利用側が件数から推測することになる。
     */
    describe('対象単位の結果 (ValerianDillon/download-helper#54)', () => {
      test('取得に失敗した対象だけが failed になり、他は written のまま残る', async () => {
        const obj = createObjWithCovers();
        const fetchFile = async (url: string) => (url.includes('p2-file') ? null : new Blob([new Uint8Array([1])]));
        const result = await runForResult(obj, fetchFile);

        expect(result.assets).toEqual([
          { postIndex: 0, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
          { postIndex: 0, kind: 'file', archiveName: 'file.png', outcome: 'written' },
          { postIndex: 1, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
          { postIndex: 1, kind: 'file', archiveName: 'file.png', outcome: 'failed' },
        ]);
        expect(result.failedFileCount).toBe(1);
      });

      test('中断で到達しなかった対象は skipped として残る', async () => {
        const obj = createObjWithCovers();
        const controller = new AbortController();
        // 最初のカバーを書いた直後に中断する。以降の 3 件は到達しない
        const fetchFile = async () => {
          const blob = new Blob([new Uint8Array([1])]);
          controller.abort();
          return blob;
        };
        const result = await runForResult(obj, fetchFile, controller.signal);

        expect(result.assets).toEqual([
          { postIndex: 0, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
          { postIndex: 0, kind: 'file', archiveName: 'file.png', outcome: 'skipped' },
          { postIndex: 1, kind: 'cover', archiveName: 'cover.png', outcome: 'skipped' },
          { postIndex: 1, kind: 'file', archiveName: 'file.png', outcome: 'skipped' },
        ]);
        expect(result.aborted).toBe(true);
        // 中断由来の欠落は failedFileCount には数えない (既存の意味論)
        expect(result.failedFileCount).toBe(0);
      });

      test('カバーを持たない投稿は cover の結果を持たない', async () => {
        const base = createObjWithCovers();
        const obj = withManifest({
          ...base,
          posts: [{ ...base.posts[0], cover: undefined }, base.posts[1]],
        });
        const fetchFile = async () => new Blob([new Uint8Array([1])]);
        const result = await runForResult(obj, fetchFile);

        expect(result.assets).toEqual([
          { postIndex: 0, kind: 'file', archiveName: 'file.png', outcome: 'written' },
          { postIndex: 1, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
          { postIndex: 1, kind: 'file', archiveName: 'file.png', outcome: 'written' },
        ]);
      });
    });

    test('添付ファイル失敗あり: 失敗した添付は writtenFileCount に含めず failedFileCount に数える。投稿自体は完了扱いになる', async () => {
      const obj = createObjWithCovers();
      const fetchFile = async (_url: string, _name: string, context: { kind: 'cover' | 'file' }) =>
        context.kind === 'file' && _url === 'https://example.com/p1-file.png' ? null : new Blob([new Uint8Array([1])]);
      const result = await runForResult(obj, fetchFile);
      expect(result.completedPostCount).toBe(2);
      expect(result.totalPostCount).toBe(2);
      expect(result.writtenFileCount).toBe(3); // cover x2 + file x1 (post2 のみ成功)
      expect(result.failedFileCount).toBe(1);
      expect(result.aborted).toBe(false);
    });

    test('カバー失敗あり: 失敗したカバーは writtenFileCount に含めず failedFileCount に数える。投稿自体は完了扱いになる (カバー画像の最終的な失敗を計上する、fanbox-downloader-extension#18 対応)', async () => {
      const obj = createObjWithCovers();
      const fetchFile = async (url: string) =>
        url === 'https://example.com/p1-cover.png' ? null : new Blob([new Uint8Array([1])]);
      const result = await runForResult(obj, fetchFile);
      expect(result.completedPostCount).toBe(2);
      expect(result.writtenFileCount).toBe(3); // cover x1 (post2) + file x2
      expect(result.failedFileCount).toBe(1);
      expect(result.aborted).toBe(false);
      expect(result.assets.map((asset) => [asset.postIndex, asset.kind, asset.outcome])).toEqual([
        [0, 'cover', 'failed'],
        [0, 'file', 'written'],
        [1, 'cover', 'written'],
        [1, 'file', 'written'],
      ]);
    });

    test('中断時: 打ち切られた投稿は completedPostCount に含めず、aborted は true になる', async () => {
      const obj = createObjWithCovers();
      const controller = new AbortController();
      const fetchFile = async (url: string) => {
        if (url === 'https://example.com/p1-file.png') {
          // post1 のファイル取得完了直後 (post1 完了直後、post2 開始前) に中断する
          controller.abort();
        }
        return new Blob([new Uint8Array([1])]);
      };
      const result = await runForResult(obj, fetchFile, controller.signal);
      expect(result.completedPostCount).toBe(1); // post1 のみ完了、post2 は未着手
      expect(result.totalPostCount).toBe(2);
      expect(result.writtenFileCount).toBe(2); // post1 の cover + file
      expect(result.failedFileCount).toBe(0);
      expect(result.aborted).toBe(true);
    });

    test('中断による fetchFile の null 応答は failedFileCount に数えない', async () => {
      const obj = createObjWithCovers();
      const controller = new AbortController();
      const fetchFile = async (url: string) => {
        if (url === 'https://example.com/p1-file.png') {
          // このファイル自体の取得中に中断される (top-of-loop の signal チェックをすり抜けた後に発生する中断)
          controller.abort();
          return null;
        }
        return new Blob([new Uint8Array([1])]);
      };
      const result = await runForResult(obj, fetchFile, controller.signal);
      expect(result.aborted).toBe(true);
      expect(result.failedFileCount).toBe(0); // 中断由来の null は失敗として数えない
      expect(result.completedPostCount).toBe(0); // post1 はカバーのみ完了、添付未完了のため未完了扱い
      expect(result.writtenFileCount).toBe(1); // post1 の cover のみ
      // 中断で落ちた対象を failed に更新する回帰を塞ぐ (ValerianDillon/download-helper#54)
      expect(result.assets).toEqual([
        { postIndex: 0, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
        { postIndex: 0, kind: 'file', archiveName: 'file.png', outcome: 'skipped' },
        { postIndex: 1, kind: 'cover', archiveName: 'cover.png', outcome: 'skipped' },
        { postIndex: 1, kind: 'file', archiveName: 'file.png', outcome: 'skipped' },
      ]);
    });

    test('ファイルループ先頭の中断チェックで打ち切られる場合、未着手のファイルは fetchFile が呼ばれない', async () => {
      // 投稿 1 件に添付を 2 件持たせ、1 件目取得後に signal を立てる。
      // 2 件目はループ先頭の signal チェック (fetchFile 呼び出し前) で打ち切られる分岐であり、
      // 「fetchFile が null を返した直後に signal.aborted を見る」分岐 (別テストでカバー済み) とは経路が異なる
      const obj: DownloadJsonObj = withManifest({
        posts: [
          {
            postId: 'p1',
            originalName: 'post1',
            encodedName: 'post1',
            informationText: '{}',
            htmlText: '<p>1</p>',
            bodyIncluded: true,
            files: [
              { url: 'https://example.com/p1-file1.png', originalName: 'file1.png', encodedName: 'file1.png' },
              { url: 'https://example.com/p1-file2.png', originalName: 'file2.png', encodedName: 'file2.png' },
            ],
            tags: [],
            cover: { url: 'https://example.com/p1-cover.png', name: 'cover.png' },
          },
        ],
        id: 'creator-id',
        url: 'https://example.com',
        tags: [],
        fileCount: 2,
        postCount: 1,
      });
      const controller = new AbortController();
      const calledUrls: string[] = [];
      const fetchFile = async (url: string) => {
        calledUrls.push(url);
        if (url === 'https://example.com/p1-file1.png') {
          // file1 の取得完了直後、file2 のループ先頭チェックより前に中断する
          controller.abort();
        }
        return new Blob([new Uint8Array([1])]);
      };
      const result = await runForResult(obj, fetchFile, controller.signal);
      expect(calledUrls).toEqual(['https://example.com/p1-cover.png', 'https://example.com/p1-file1.png']);
      expect(result.aborted).toBe(true);
      expect(result.completedPostCount).toBe(0); // file2 未着手のため投稿は未完了
      expect(result.totalPostCount).toBe(1);
      expect(result.writtenFileCount).toBe(2); // cover + file1
      expect(result.failedFileCount).toBe(0);
      // 複数添付の並びがずれる回帰を塞ぐ (ValerianDillon/download-helper#54)
      expect(result.assets).toEqual([
        { postIndex: 0, kind: 'cover', archiveName: 'cover.png', outcome: 'written' },
        { postIndex: 0, kind: 'file', archiveName: 'file1.png', outcome: 'written' },
        { postIndex: 0, kind: 'file', archiveName: 'file2.png', outcome: 'skipped' },
      ]);
    });

    test('カバー取得が中断により null を返す場合、failedFileCount に数えず投稿は completedPostCount に含めない', async () => {
      const obj = createObjWithCovers();
      const controller = new AbortController();
      const fetchFile = async (url: string) => {
        if (url === 'https://example.com/p1-cover.png') {
          // カバー自体の取得中に中断される (post1 のカバー fetchFile 呼び出し中、top-of-loop チェックはまだ通過済み)
          controller.abort();
          return null;
        }
        return new Blob([new Uint8Array([1])]);
      };
      const result = await runForResult(obj, fetchFile, controller.signal);
      expect(result.aborted).toBe(true);
      expect(result.failedFileCount).toBe(0); // 中断由来の null は失敗として数えない
      expect(result.completedPostCount).toBe(0); // post1 はカバーすら書けていないため未完了
      expect(result.totalPostCount).toBe(2);
      expect(result.writtenFileCount).toBe(0);
      // カバー取得中の中断でも failed にしない (ValerianDillon/download-helper#54)
      expect(result.assets).toEqual([
        { postIndex: 0, kind: 'cover', archiveName: 'cover.png', outcome: 'skipped' },
        { postIndex: 0, kind: 'file', archiveName: 'file.png', outcome: 'skipped' },
        { postIndex: 1, kind: 'cover', archiveName: 'cover.png', outcome: 'skipped' },
        { postIndex: 1, kind: 'file', archiveName: 'file.png', outcome: 'skipped' },
      ]);
    });

    test('全データを書き終えたあと (最終 zip.close() 実行中) に signal.aborted になった場合、aborted は false のまま', async () => {
      const obj = createObjWithCovers();
      const controller = new AbortController();
      // カバー x2 + 添付 x2 = 4 回の fetchFile 呼び出しのうち、最後 (post2 の添付) の直前で abort する。
      // それより前に abort すると、以後の投稿/ファイルループの先頭チェックで中断分岐に入ってしまい、
      // 検証したい「全部書き終わった後に signal が立った」状況を作れないため、最後の呼び出しに限定する
      let callCount = 0;
      const totalCalls = 4;
      const fetchFile = async () => {
        callCount++;
        if (callCount === totalCalls) {
          controller.abort();
        }
        return new Blob([new Uint8Array([1])]);
      };
      const result = await runForResult(obj, fetchFile, controller.signal);
      expect(result.aborted).toBe(false);
      expect(result.completedPostCount).toBe(2);
      expect(result.totalPostCount).toBe(2);
      expect(result.writtenFileCount).toBe(4);
      expect(result.failedFileCount).toBe(0);
    });

    test('fetchFile の第 3 引数 context.kind がカバー/添付それぞれ正しく渡る', async () => {
      const obj = createObjWithCovers();
      const calls: { url: string; kind: 'cover' | 'file' }[] = [];
      const fetchFile = async (url: string, _name: string, context: { kind: 'cover' | 'file' }) => {
        calls.push({ url, kind: context.kind });
        return new Blob([new Uint8Array([1])]);
      };
      await runForResult(obj, fetchFile);
      expect(calls).toEqual([
        { url: 'https://example.com/p1-cover.png', kind: 'cover' },
        { url: 'https://example.com/p1-file.png', kind: 'file' },
        { url: 'https://example.com/p2-cover.png', kind: 'cover' },
        { url: 'https://example.com/p2-file.png', kind: 'file' },
      ]);
    });

    /** 取得と待機を呼ばれた順に並べる */
    async function fetchAndSleepOrder(obj: DownloadJsonObj, value: Blob | null): Promise<string[]> {
      const events: string[] = [];
      const recordingUtils = Object.assign(new DownloadUtils(), {
        sleep: async (ms: number) => {
          events.push(`sleep ${ms}`);
        },
      });
      await runDownloadZip(
        obj,
        {
          fetchFile: async (url) => {
            events.push(url.replace('https://example.com/', ''));
            return value;
          },
        },
        new DownloadHelper(recordingUtils),
      );
      return events;
    }

    test.each([
      ['書けた', new Blob([new Uint8Array([1])])],
      ['取得に失敗した', null],
    ])('添付ごとの待機は、後に取得が無い最後の添付だけ省く (%s 場合)', async (_label, value) => {
      expect(await fetchAndSleepOrder(createObjWithCovers(), value)).toEqual([
        'p1-cover.png',
        'p1-file.png',
        'sleep 100',
        'p2-cover.png',
        'p2-file.png',
      ]);
    });

    test('最後の添付の後にカバーの取得が続くなら、待機を残す', async () => {
      const [first, second] = createObjWithCovers().posts;
      const obj = withManifest({
        posts: [first, { ...second, files: [] }],
        id: 'creator-id',
        url: 'https://example.com',
        tags: [],
        fileCount: 1,
        postCount: 2,
      });
      expect(await fetchAndSleepOrder(obj, new Blob([new Uint8Array([1])]))).toEqual([
        'p1-cover.png',
        'p1-file.png',
        'sleep 100',
        'p2-cover.png',
      ]);
    });
  });

  // ----------------------------------------------------------
  // createWritable() 後のコールバック例外に対する cleanup (ValerianDillon/download-helper#17 フォローアップ)
  // fetchFile / log / progress / remainTime は呼び出し側が渡すコールバックであり、例外を投げうる。
  // ZIP writer は自分では writable を破棄しないため、downloadZip が createWritable() 以降を try/catch し、catch で zip.abort() を
  // 呼んで writable を破棄することを確認する。
  // ----------------------------------------------------------
  describe('createWritable() 後のコールバック例外に対する cleanup (ValerianDillon/download-helper#17 フォローアップ)', () => {
    function buildMockHandle(): { mock: MockWritableStream; handle: FileSystemFileHandle } {
      const mock = new MockWritableStream();
      const handle = {
        async createWritable() {
          return mock as unknown as FileSystemWritableFileStream;
        },
      };
      return { mock, handle: handle as unknown as FileSystemFileHandle };
    }

    test('fetchFile が例外を投げると、その例外が伝播し writable が abort され close は呼ばれない', async () => {
      const obj = createValidObj();
      const { mock, handle } = buildMockHandle();
      const fetchError = new Error('network error');
      const fetchFile = async () => {
        throw fetchError;
      };
      await expect(
        helper.downloadZip(
          obj,
          () => {},
          () => {},
          () => {},
          { handle, fetchFile },
        ),
      ).rejects.toThrow(fetchError);
      expect(mock.aborted).toBe(true);
      expect(mock.abortReason).toBe(fetchError);
      expect(mock.closed).toBe(false);
    });

    test('log コールバックが例外を投げると、その例外が伝播し writable が abort され close は呼ばれない', async () => {
      const obj = createValidObj();
      const { mock, handle } = buildMockHandle();
      const logError = new Error('log failed');
      const fetchFile = async () => new Blob([new Uint8Array([1])]);
      const log = () => {
        throw logError;
      };
      await expect(
        helper.downloadZip(
          obj,
          () => {},
          log,
          () => {},
          { handle, fetchFile },
        ),
      ).rejects.toThrow(logError);
      expect(mock.aborted).toBe(true);
      expect(mock.abortReason).toBe(logError);
      expect(mock.closed).toBe(false);
    });

    test('progress コールバックが例外を投げると、その例外が伝播し writable が abort され close は呼ばれない', async () => {
      const obj = createValidObj();
      const { mock, handle } = buildMockHandle();
      const progressError = new Error('progress failed');
      const fetchFile = async () => new Blob([new Uint8Array([1])]);
      const progress = () => {
        throw progressError;
      };
      await expect(
        helper.downloadZip(
          obj,
          progress,
          () => {},
          () => {},
          { handle, fetchFile },
        ),
      ).rejects.toThrow(progressError);
      expect(mock.aborted).toBe(true);
      expect(mock.abortReason).toBe(progressError);
      expect(mock.closed).toBe(false);
    });

    test('remainTime コールバックが例外を投げると、その例外が伝播し writable が abort され close は呼ばれない', async () => {
      const obj = createValidObj();
      const { mock, handle } = buildMockHandle();
      const remainTimeError = new Error('remainTime failed');
      const fetchFile = async () => new Blob([new Uint8Array([1])]);
      const remainTime = () => {
        throw remainTimeError;
      };
      await expect(
        helper.downloadZip(
          obj,
          () => {},
          () => {},
          remainTime,
          { handle, fetchFile },
        ),
      ).rejects.toThrow(remainTimeError);
      expect(mock.aborted).toBe(true);
      expect(mock.closed).toBe(false);
    });
  });

  // 添付は数 GiB になりうるので、Blob のまま stream で zip.js に渡す。
  describe('添付の ZIP への書き込み', () => {
    // zip.js の 64 KiB の区切りをまたぎ、端数が残る大きさ
    const largeData = Uint8Array.from({ length: 3 * 1024 * 1024 + 7 }, (_, i) => (i * 31 + (i >>> 16)) & 0xff);
    const ENTRY = 'creator-id/post1/a.png';

    function readStoredEntry(buf: Uint8Array, name: string): { data: Uint8Array; crc32: number } {
      const entry = parseCentralDirectory(buf).byName.get(name);
      if (entry === undefined) throw new Error(`テスト対象の ZIP エントリがありません: ${name}`);
      const offset = entry.localHeaderOffset;
      const start = offset + 30 + readUint16(buf, offset + 26) + readUint16(buf, offset + 28);
      const end = start + entry.compressedSize;
      // local header は data descriptor を使うので、CRC は descriptor から読む
      return { data: buf.subarray(start, end), crc32: readUint32(buf, end + 4) };
    }

    function run(
      fetchFile: DownloadZipOptions['fetchFile'],
      options: { signal?: AbortSignal; onWrite?: (written: number) => void } = {},
    ) {
      const mock = new MockWritableStream();
      let written = 0;
      const handle = {
        async createWritable() {
          return {
            write: async (data: Uint8Array) => {
              written += data.length;
              options.onWrite?.(written);
              await mock.write(data);
            },
            close: () => mock.close(),
            abort: (reason?: unknown) => mock.abort(reason),
          } as unknown as FileSystemWritableFileStream;
        },
      } as unknown as FileSystemFileHandle;
      const result = helper.downloadZip(
        createValidObj(),
        () => {},
        () => {},
        () => {},
        { handle, fetchFile, signal: options.signal },
      );
      return { mock, result };
    }

    test('添付の全体を配列に読み込まず、複数の chunk にわたる内容と CRC をそのまま書く', async () => {
      const arrayBuffer = spyOn(Blob.prototype, 'arrayBuffer');
      try {
        const { mock, result } = run(async () => new Blob([largeData]));
        await result;

        expect(arrayBuffer).not.toHaveBeenCalled();
        const entry = readStoredEntry(mock.toBuffer(), ENTRY);
        expect(Buffer.from(entry.data).equals(largeData)).toBe(true);
        expect(entry.crc32).toBe(Bun.hash.crc32(largeData));
      } finally {
        arrayBuffer.mockRestore();
      }
    });

    test('空の添付は、大きさ 0 のエントリにする', async () => {
      const { mock, result } = run(async () => new Blob([]));

      expect((await result).writtenFileCount).toBe(2);
      expect(mock.closed).toBe(true);
      const entry = readStoredEntry(mock.toBuffer(), ENTRY);
      expect(entry.data.length).toBe(0);
    });

    test('添付の読み出しが途中で失敗したら、その例外を投げて writable を abort し close しない', async () => {
      const readError = new Error('read failed');
      class BrokenBlob extends Blob {
        override stream(): ReturnType<Blob['stream']> {
          let pulls = 0;
          return new ReadableStream<Uint8Array<ArrayBuffer>>({
            pull(controller) {
              if (pulls++ === 0) controller.enqueue(new Uint8Array(128 * 1024));
              else controller.error(readError);
            },
          }) as ReturnType<Blob['stream']>;
        }
      }
      const { mock, result } = run(async () => new BrokenBlob([largeData]));

      await expect(result).rejects.toBe(readError);
      expect(mock.aborted).toBe(true);
      expect(mock.closed).toBe(false);
    });

    test('添付の書き込みが途中で失敗したら、その例外を投げて writable を abort し close しない', async () => {
      const writeError = new Error('disk full');
      const { mock, result } = run(async () => new Blob([largeData]), {
        onWrite: (written) => {
          if (written > 1024 * 1024) throw writeError;
        },
      });

      await expect(result).rejects.toBe(writeError);
      expect(mock.aborted).toBe(true);
      expect(mock.closed).toBe(false);
    });

    test('添付の書き込み中に中断されたら、そのエントリを書き終えて ZIP を閉じる', async () => {
      const controller = new AbortController();
      const { mock, result } = run(async () => new Blob([largeData]), {
        signal: controller.signal,
        onWrite: (written) => {
          if (written > 1024 * 1024) controller.abort();
        },
      });

      const summary = await result;
      expect(summary.aborted).toBe(true);
      expect(summary.writtenFileCount).toBe(1);
      expect(summary.assets.map((it) => it.outcome)).toEqual(['written', 'skipped']);
      expect(mock.closed).toBe(true);
      const buf = mock.toBuffer();
      expect(Buffer.from(readStoredEntry(buf, ENTRY).data).equals(largeData)).toBe(true);
      expect(parseCentralDirectory(buf).byName.has('creator-id/post2/b.png')).toBe(false);
    });
  });

  /**
   * showSaveFilePicker は解決した時点で対象ファイルの中身を空にする。
   * 利用側が自分で picker を呼ぶ場合、入力の不備をその前に検出できなければ、
   * 書くものが無いまま利用者のファイルだけが空になる。
   */
  describe('preflight (picker より前の検証)', () => {
    test('検証を通った入力そのものと manifest の写しを返す', () => {
      const obj = createValidObj();
      const result = helper.preflight(obj);

      expect(result.json).toBe(obj);
      expect(result.manifest).toEqual(obj.manifest);
      // 写しであって同じオブジェクトではない (以降の getter の読み直しから切り離す)
      expect(result.manifest).not.toBe(obj.manifest);
    });

    // legacy allocator は投稿タイトルが a / a / a_1 のとき a_2 / a_1 / a_1 を割り当てうる。
    // isDownloadJsonObj は通るので、この検証が無いと picker を開いた後で初めて落ちる
    test('isDownloadJsonObj を通る入力でも、投稿ディレクトリ名が重複していれば落ちる', () => {
      const base = createValidObj();
      const obj = withManifest({
        ...base,
        posts: base.posts.map((post) => ({ ...post, encodedName: 'a_1' })),
      });

      expect(helper.isDownloadJsonObj(obj)).toBe(true);
      expect(() => helper.preflight(obj)).toThrow('post.encodedName が重複しています');
    });

    /**
     * `downloadZip` が `encodedId` を計算し直さないことを固定する。
     *
     * 計算し直すと、検証したのとは別の値でルートディレクトリを作りうる。
     * 観測手段として呼び出しごとに違う名前を返す `DownloadUtils` を使うが、これは契約外の実装である
     * (`DownloadHelper` の constructor は名前が決定的であることを要求する)。ここで確かめているのは
     * 「再計算していない」ことであって、非決定的な utils に対する保証ではない。
     */
    test('検証を通った encodedId を書き出しに使う', async () => {
      class DriftingUtils extends DownloadUtils {
        private idReads = 0;
        override encodeFileName(name: string): string {
          if (name !== 'creator-id') return super.encodeFileName(name);
          this.idReads += 1;
          return this.idReads === 1 ? 'creator-id' : '..';
        }
      }
      const drifting = new DownloadHelper(new DriftingUtils());

      const buf = await runDownloadZip(createValidObj(), undefined, drifting);

      const names = parseCentralDirectory(buf).entries.map((entry) => entry.name);
      expect(names).not.toContain('../');
      expect(names).toContain('creator-id/');
    });

    test('投稿メタデータを固定名 post.json で書き出す', async () => {
      const base = createValidObj();
      const obj = withManifest({
        ...base,
        posts: [
          {
            ...base.posts[0],
            updatedDatetime: '2024-01-02T00:00:00Z',
            postType: 'article',
          },
          base.posts[1],
        ],
      });
      const buf = await runDownloadZip(obj);
      const names = parseCentralDirectory(buf).entries.map((entry) => entry.name);
      expect(names).toContain('creator-id/post1/post.json');
      expect(names).not.toContain('creator-id/post1/info.json');
      expect(JSON.parse(readStoredTextEntry(buf, 'creator-id/post1/post.json'))).toEqual({
        schemaVersion: 1,
        postId: 'p1',
        creatorId: 'creator-id',
        title: 'post1',
        url: 'https://www.fanbox.cc/@creator-id/posts/p1',
        publishedDatetime: '2024-01-01T00:00:00Z',
        updatedDatetime: '2024-01-02T00:00:00Z',
        postType: 'article',
        tags: [],
        body: { included: true, storedFilename: 'index.html' },
        assets: [
          {
            kind: 'file',
            assetId: 'f1-1',
            originalFilename: 'a.png',
            extension: '',
            storedFilename: 'a.png',
          },
        ],
      });
    });

    test('投稿本文を選ばなくても post.json を保存し、投稿の index.html は書かない', async () => {
      const base = createValidObj();
      const obj = withManifest({
        ...base,
        posts: base.posts.map((post) => ({ ...post, bodyIncluded: false })),
      });
      const buf = await runDownloadZip(obj);
      const names = parseCentralDirectory(buf).entries.map((entry) => entry.name);
      expect(names).toContain('creator-id/post1/post.json');
      expect(names).not.toContain('creator-id/post1/index.html');
      expect(JSON.parse(readStoredTextEntry(buf, 'creator-id/post1/post.json')).body).toEqual({
        included: false,
        storedFilename: null,
      });
      expect(readStoredTextEntry(buf, 'creator-id/index.html')).not.toContain('./post1/index.html');
    });

    // manifest の不整合は isDownloadJsonObj が先に弾くので、専用の文言には到達しない。
    // preflight 内の isDownloadManifest は写しと元の値が食い違う入力のためにある
    // (「検証の途中で値を変える getter がある manifest」のテストを参照)
    test.each([
      ['manifest を持たない', (base: DownloadJsonObj) => ({ ...base, manifest: undefined })],
      [
        'manifest が入力の投稿と対応していない',
        (base: DownloadJsonObj) => ({ ...base, manifest: { ...base.manifest, posts: [] } }),
      ],
      [
        'manifest の creatorId が入力の id と違う',
        (base: DownloadJsonObj) => ({ ...base, manifest: { ...base.manifest, creatorId: 'other' } }),
      ],
    ])('%s 入力を型検証で弾く', (_label, build) => {
      expect(() => helper.preflight(build(createValidObj()))).toThrow('ダウンロード対象オブジェクトの型が不正');
    });

    // preflight → picker → downloadZip という実際の経路を、同じオブジェクトで通す。
    // build() を 2 回呼ぶ形のテストでは、同一入力を 2 度通したときの挙動を確かめられない
    test('同じオブジェクトを preflight に通してから downloadZip に渡せる', async () => {
      const obj = createValidObj();
      const checked = helper.preflight(obj);

      expect(checked.encodedId).toBe('creator-id');
      await expect(runDownloadZip(checked.json)).resolves.toBeInstanceOf(Uint8Array);
    });

    // downloadZip が picker より前に弾く条件は preflight にすべて入っている必要がある。
    // 片方にしか無い条件が生まれると、利用側が preflight を通しても picker の後で落ちる
    test.each([
      [
        'id が不正',
        () => {
          const base = createValidObj();
          // creatorId は id と一致していないと manifest の検証で先に落ちる
          return { ...base, id: '..', manifest: { ...base.manifest, creatorId: '..' } } as DownloadJsonObj;
        },
        'id が不正な値です',
      ],
      [
        '投稿ディレクトリ名がルートの予約名と衝突',
        () => {
          const base = createValidObj();
          return withManifest({
            ...base,
            posts: [{ ...base.posts[0], encodedName: 'index.html' }, base.posts[1]],
          });
        },
        'ルートの予約名と衝突',
      ],
      [
        '投稿ディレクトリ名が不正',
        () => {
          const base = createValidObj();
          return withManifest({ ...base, posts: [{ ...base.posts[0], encodedName: 'a/b' }, base.posts[1]] });
        },
        'post.encodedName が不正な値です',
      ],
      [
        '投稿ディレクトリ名が重複',
        () => {
          const base = createValidObj();
          return withManifest({
            ...base,
            posts: base.posts.map((post) => ({ ...post, encodedName: 'same' })),
          });
        },
        'post.encodedName が重複しています',
      ],
      [
        'カバー名が不正',
        () => {
          const base = createValidObj();
          return withManifest({
            ...base,
            posts: [{ ...base.posts[0], cover: { url: 'https://example.com/c.png', name: '..' } }, base.posts[1]],
          });
        },
        'post.cover.name が不正な値です',
      ],
      [
        'カバー名が投稿ディレクトリの予約名と衝突',
        () => {
          const base = createValidObj();
          return withManifest({
            ...base,
            posts: [
              { ...base.posts[0], cover: { url: 'https://example.com/c.png', name: 'post.json' } },
              base.posts[1],
            ],
          });
        },
        '予約名',
      ],
      [
        'アセット名が不正',
        () => {
          const base = createValidObj();
          return withManifest({
            ...base,
            posts: [
              {
                ...base.posts[0],
                files: [{ url: 'https://example.com/a.png', originalName: 'a/b.png', encodedName: 'a/b.png' }],
              },
              base.posts[1],
            ],
          });
        },
        'file.encodedName が不正な値です',
      ],
      [
        'エントリ名が UTF-8 で 65535 bytes を超える',
        () => {
          const base = createValidObj();
          // ルートディレクトリのエントリ名は `${encodedId}/` なので、id が 65535 文字で 65536 bytes になる
          const id = 'a'.repeat(65535);
          return { ...base, id, manifest: { ...base.manifest, creatorId: id } } as DownloadJsonObj;
        },
        'エントリ名が長すぎます',
      ],
      [
        'アセット名が投稿ディレクトリの予約名と衝突',
        () => {
          const base = createValidObj();
          return withManifest({
            ...base,
            posts: [
              {
                ...base.posts[0],
                files: [{ url: 'https://example.com/a.png', originalName: 'index.html', encodedName: 'index.html' }],
              },
              base.posts[1],
            ],
          });
        },
        '予約名',
      ],
    ])('%s な入力は preflight と downloadZip の両方が同じ理由で落ちる', async (_label, build, message) => {
      expect(() => helper.preflight(build())).toThrow(message);
      await expect(runDownloadZip(build())).rejects.toThrow(message);
    });

    test('最も長いエントリ名が UTF-8 でちょうど 65535 bytes なら通る', () => {
      const base = createValidObj();
      const id = 'a'.repeat(65535 - '/download-manifest.json'.length);
      expect(() => helper.preflight({ ...base, id, manifest: { ...base.manifest, creatorId: id } })).not.toThrow();
    });
  });
});
