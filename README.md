# fanbox-downloader-extension

pixiv FANBOX の投稿を ZIP として一括ダウンロードする Chrome 拡張 (Manifest V3)。

[fanbox-downloader](https://github.com/ValerianDillon/fanbox-downloader) のブックマークレット版を Chrome 拡張に移行したもの。
`host_permissions` による CORS 回避により、1 クリックでデータ収集からZIPダウンロードまで完結する。

## 利用上の注意

本拡張は非公式であり、ピクシブ株式会社が開発、配布、承認するものではない。
利用者自身が現在のアカウントで正当に閲覧できる投稿を個人用に保存する用途を想定している。
アクセス権限の回避、取得したコンテンツの再配布、第三者の権利を侵害する利用には使用しないこと。
本拡張を利用したアクセスと取得物の管理には、[pixivおよびpixivFANBOXの利用規約](https://policies.pixiv.net/)と各クリエイターが定めた条件が適用される。
本リポジトリの MIT License は拡張のソースコードにだけ適用され、取得した投稿コンテンツの利用権を付与しない。

## インストール

Chrome Web Store には未公開。ローカルからサイドロードする。

### Release ZIP を使う

1. [Releases](https://github.com/ValerianDillon/fanbox-downloader-extension/releases) から対象バージョンの `fanbox-downloader-extension-vX.Y.Z.zip` をダウンロードする
2. ZIP を任意のディレクトリへ展開する
3. `chrome://extensions` を開く
4. 「デベロッパーモード」を有効化する
5. 「パッケージ化されていない拡張機能を読み込む」から、ZIP を展開したディレクトリを選択する

### 新しいバージョンに更新する

1. 新しいバージョンの ZIP をダウンロードして展開する
2. Chrome に読み込んでいるディレクトリの中身を、展開した中身に置き換える (`manifest.json` がディレクトリの直下にある状態にする)
3. `chrome://extensions` で、拡張の再読み込みボタンを押す
4. 開いている FANBOX のページを再読み込みする

ディレクトリの場所と名前を変えず、拡張も削除しないこと。
Chrome はディレクトリの場所で拡張を見分けるので、別のディレクトリから読み込むと別の拡張として扱われ、前回保存済みの記録、診断ログ、パネルの位置と大きさが引き継がれない。
`chrome://extensions` で拡張を削除すると、これらは消える。

### Release ZIP を検証する

v3.1.0 より後のリリースの ZIP には、このリポジトリの GitHub Actions でビルドしたことを示す署名付きの証明書 (artifact attestation) が付く。
ZIP を展開する前に [GitHub CLI](https://cli.github.com/) で検証すると、ZIP がこのリポジトリのリリース用 workflow で作られ、その後に書き換えられていないことを確認できる。
`gh auth login` でログインし、`vX.Y.Z` をダウンロードしたバージョンに置き換えて実行する。

```bash
gh attestation verify fanbox-downloader-extension-vX.Y.Z.zip \
  --repo ValerianDillon/fanbox-downloader-extension \
  --signer-workflow ValerianDillon/fanbox-downloader-extension/.github/workflows/release.yml
```

検証に成功すると `Verification succeeded!` と表示される。
v3.1.0 以前の ZIP には証明書が無く、このコマンドは失敗する。

### ソースからビルドする

```bash
git clone https://github.com/ValerianDillon/fanbox-downloader-extension.git
cd fanbox-downloader-extension
bun install
bun run build
```

1. `chrome://extensions` を開く
2. 「デベロッパーモード」を有効化する
3. 「パッケージ化されていない拡張機能を読み込む」から `dist/` ディレクトリを選択する

## 使い方

1. FANBOX のクリエイターページ (`fanbox.cc/@creator`) または投稿ページ (`fanbox.cc/@creator/posts/123`) を開く
2. 右下の青い丸いボタンをクリック
3. 設定パネルで必要に応じてオプションを変更 (パネルは見出しのドラッグで動かし、縁や角のドラッグで大きさを変えられる。見出しのダブルクリックで元に戻る)
   - **無料の投稿を除外**: 無料公開の投稿をスキップ (クリエイターページのみ)
   - **収集する件数の上限**: 取得する投稿数を制限 (クリエイターページのみ)
   - **前回保存済みの投稿も選択した状態で表示**: 前回保存済みの投稿も選択画面で最初から選ぶ (前回保存済みの記録があるときのみ)
   - 「詳細設定と診断ログ」を開くと、次の項目が出る
     - **投稿情報の取得間隔**: FANBOX API の要求開始間隔を設定 (クリエイターページのみ、メディア取得には適用しない)
     - **同時に取得するファイルの数**: カバーと添付の同時取得数を 1〜4 で設定
     - **投稿情報ファイルを読み込む**: 選択画面の「投稿情報の書き出し」で保存したファイルを使い、収集せずに選択画面へ進む
     - **診断ログを記録する**: エラーや遅さの原因を調べるための記録を残す (下の「診断ログ」)
4. 「投稿を収集」をクリックすると、投稿の収集が始まる
5. 収集が終わると選択画面が出る。ダウンロードする投稿・投稿本文・添付の拡張子・カバー画像を絞り込む
   支援プランの範囲外などで閲覧できない投稿があるときはその件数を保存の対象外として示し、取得できなかった投稿や一覧ページがあるときはその件数を、収集を途中で打ち切ったときはその理由を見出しの下に表示する。
6. 「ダウンロード (N 件)」をクリックして保存先を選ぶと、ZIP の生成が始まる

保存先を選ぶのは選択画面の確定時である。
収集の前に選ばせると、収集に時間がかかったときに保存先だけ確保して何も書かないファイルが残りうる。

## 診断ログ

ダウンロードが失敗したり遅かったりしたときに、原因を調べるための記録である。
設定パネルの「詳細設定と診断ログ」にある「診断ログを記録する」をオンにすると、その後に始めた収集とダウンロードから残る。

- 残すのは、設定の値、時刻、かかった時間、件数、大きさ、エラーの種類である。クリエイター名、投稿名、URL、ファイル名は残さない
- ブラウザの中 (`chrome.storage.local`) に最大 3 MiB まで保存し、超えた分は古いものから消える。外部へは送信しない
- 「診断ログを書き出す」で JSON ファイルに保存し、「診断ログを削除」で削除できる
- 前回保存済みの記録を書く容量が足りなくなると、診断ログはすべて消え、記録も止まる

## 機能

- クリエイターの全投稿 または 単一投稿のダウンロード
- 収集後の絞り込み (投稿 × 投稿本文 × 添付の拡張子 × カバー画像)
- タイトル・postId・公開日・更新日による投稿の絞り込みと、投稿ごとのファイル構成表示
- 前回保存済み投稿のグレー表示と差分選択
- 投稿情報 JSON の import / export による収集結果の持ち運び
- 対応コンテンツタイプ: 画像、ファイル、記事 (複合コンテンツ)、テキスト
- 投稿ごとのフォルダ分け、`post.json`、HTML ページ生成 (フォルダ名は `<タイトル> [<postId>]`、メディア名は `001.ext` からの連番)
- 投稿本文 HTML 内の文字リンク (`<a>`) の保持
- ルート index.html でタグフィルタリング
- ZIP64 対応のストリーミング ZIP 生成と、リトライ付き並列ダウンロード
- SPA ナビゲーション対応 (ページ遷移で FAB が自動更新)
- Shadow DOM によるスタイル隔離 (FANBOX ページの CSS と干渉しない)

## 開発

```bash
bun install         # 依存関係インストール
bun run build       # ビルド (dist/ に出力)
bun run lint        # 静的解析・フォーマット
bun run test        # ユニットテスト実行
bun run test:smoke  # 拡張の smoke test (Playwright, headless Chromium)
```

`bun run test:smoke` は拡張の smoke test を実行する。
テストビルド (`dist-test/`) を実際に Chromium (headless, WSL2 で動作確認済み) に読み込み、FAB クリックから収集・ZIP 生成までの一連の流れと、単体テストでは確認できないブラウザ上の挙動を検証する。
実ファイルへの保存 (`showSaveFilePicker` はネイティブダイアログのためブラウザ自動化では扱えない) と、ZIP エントリの mtime 反映 (`test/downloader.test.ts` でカバー済み) は対象外である。
詳細は `AGENTS.md` の「smoke test (Playwright)」を参照。

## 技術スタック

- TypeScript / Bun 1.3
- Chrome Manifest V3
- Biome 2.0 (リンター/フォーマッター)
- `packages/download-helper` (FANBOX の収集ロジック、ZIP と HTML の生成)。[furubarug/download-helper](https://github.com/furubarug/download-helper) の fork である [ValerianDillon/download-helper](https://github.com/ValerianDillon/download-helper) から移したもので、ライセンスは `packages/download-helper/LICENSE` にある

## ライセンス

MIT
