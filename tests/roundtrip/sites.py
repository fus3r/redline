"""Upstream source snapshots. Only the site subtrees are unpacked."""
import os
from pathlib import Path
import shutil
import subprocess
import sys

# Repository, commit, licence, source subtree, output directory.
SITES = {
    "astro": ("withastro/astro", "0ad80d9296d8bc5427bcfd5c306acf853f13de68", "MIT", "examples/blog", "dist"),
    "hugo": ("theNewDynamic/gohugo-theme-ananke", "803a5f20450e2769fdbe37589efdb9c7de169780", "MIT", "", "public"),
    "mkdocs": ("mkdocs/mkdocs", "bb7e8b62185b11d9f59bb7f50b13c15134f62f8a", "BSD-2-Clause", "", "site"),
    "eleventy": ("11ty/eleventy-base-blog", "8c6a4447437df8690ba194341a4d8ce056b8656e", "MIT", "", "_site"),
    "vitepress": ("vuejs/vitepress", "1fc537b78cda287fa23c1129a815ad9455fd8106", "MIT", "docs", ".vitepress/dist"),
    "docusaurus": ("facebook/docusaurus", "fa8ae13e668fcbc0481ce10c0a734e2a5b397293", "MIT, docs CC-BY-4.0",
                   "packages/create-docusaurus/templates", "build"),
    "next": ("vercel/next.js", "e2c5952ef2fa03d4fb6dc4cb7ff50d26c76e7ea8", "MIT", "examples/blog-starter", "out"),
    "html": ("GITenberg/Alice-s-Adventures-in-Wonderland_11", "7f18748e114b994d5d9454d5793581bc0b9cf9d7",
             "Project Gutenberg License", "11-h", ""),
    "jekyll": ("jekyll/minima", "4de322363fca5927e6f4012cb94f6dad69ab5e6c", "MIT", "", "_site"),
    "quarto": ("openscapes/quarto-website-tutorial", "2edf5a8d5c46fc8ac447d4fa4f21a422c7eb7e40",
               "CC-BY-4.0", "", "_site"),
}
NPM = {
    "astro": "astro@5.10.0 @astrojs/mdx@4.3.0",
    "eleventy": "",
    "next": "next@12.3.4 typescript@4.9.5",
    "vitepress": "vitepress@1.6.4 vue@3.5.13 vitepress-plugin-group-icons@1.3.5 markdown-it-mathjax3@4.3.2 postcss-rtlcss@5.6.0",
    "docusaurus": "webpack@5.99.9",
}
MKDOCS = """mkdocs==1.6.1 markdown-callouts==0.3.0 mdx-gh-links==0.3.1 mkdocs-autorefs==0.5.0
mkdocs-click==0.8.1 mkdocs-literate-nav==0.6.1 mkdocs-redirects==1.2.1 mkdocstrings==0.24.0
mkdocstrings-python==1.7.5 griffe==0.38.0 pymdown-extensions==10.4 markdown==3.5.1 click==8.1.7"""


def run(cwd, *args):
    subprocess.run(args, cwd=cwd, check=True, stdout=sys.stderr)


def prepare(name, cache, work):
    repo, commit, _, subtree, _ = SITES[name]
    archive = cache / (commit + ".tar.gz")
    if not archive.exists():
        url = f"https://codeload.github.com/{repo}/tar.gz/{commit}"
        run(work, "curl", "-fsSL", "--retry", "2", url, "-o", "download")
        (work / "download").replace(archive)
    root = work / "project"
    root.mkdir()
    member = [repo.split("/")[1] + "-" + commit + "/" + subtree] if subtree else []
    run(root, "tar", "-xzf", archive, "--strip-components=" + str(1 + len(Path(subtree).parts)), *member)
    os.environ.update(NEXT_TELEMETRY_DISABLED="1", ASTRO_TELEMETRY_DISABLED="1", GOMAXPROCS="2",
                      RAYON_NUM_THREADS="2", JEKYLL_NO_BUNDLER_REQUIRE="true", TMPDIR=str(work))
    if name == "hugo":
        # Use the theme in this archive, without fetching a second version via Go.
        site = root / "exampleSite"
        theme = site / "themes" / "local"
        theme.mkdir(parents=True)
        for folder in ("layouts", "assets", "static", "i18n"):
            shutil.copytree(root / folder, theme / folder)
        config = site / "config.toml"
        config.write_text(config.read_text().replace("github.com/" + repo, "local"))
        (site / "go.mod").unlink()
        return site
    if name == "jekyll":
        with (root / "_config.yml").open("a") as f:
            f.write("\nplugins: [jekyll-feed, jekyll-seo-tag]\n")
    if name == "docusaurus":
        os.environ["NODE_OPTIONS"] = "--no-experimental-require-module"
        shutil.copytree(root / "shared", root / "classic", dirs_exist_ok=True)
        root = root / "classic"
    if name == "vitepress":
        # Build the two guide locales we scan. Keep all translations in the source index.
        config = root / ".vitepress/config/index.ts"
        config.write_text(config.read_text().replace("...shared,", "...shared, srcExclude: ['{fa,ko,pt,ru,zh}/**'],"))
    if name == "next":
        (root / "next.config.js").write_text("module.exports = { images: { unoptimized: true }, experimental: { cpus: 1 } }")
    if name in NPM:
        deps = cache / "deps" / name
        modules = deps / "node_modules"
        if not modules.exists():
            deps.mkdir(parents=True, exist_ok=True)
            if name == "vitepress":
                (deps / "package.json").write_text('{"private":true}')
            else:
                shutil.copy(root / "package.json", deps)
            run(deps, "npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", *NPM[name].split())
        if name == "docusaurus":
            # The webpack cache contains absolute paths from the previous temporary tree.
            shutil.rmtree(modules / ".cache" / "webpack", ignore_errors=True)
        (root / "node_modules").symlink_to(modules)
    if name == "mkdocs":
        packages = cache / "mkpy"
        if not packages.exists():
            run(work, "uv", "pip", "install", "--target", packages, *MKDOCS.split())
        os.environ["PYTHONPATH"] = str(packages)
    return root


def build(name, root):
    output = root / SITES[name][-1]
    if name == "html":
        return root
    if output.exists():
        shutil.rmtree(output)
    if name == "next":
        run(root, "node_modules/.bin/next", "build")
        run(root, "node_modules/.bin/next", "export")
    elif name == "docusaurus":
        run(root, "node_modules/.bin/docusaurus", "build", "--no-minify")
    elif name in NPM:
        run(root, "node_modules/.bin/" + name, *([] if name == "eleventy" else ["build"]))
    elif name == "mkdocs":
        run(root, sys.executable, "-m", "mkdocs", "build")
    elif name == "hugo":
        run(root, "hugo")
    elif name == "jekyll":
        run(root, "jekyll", "build", "--plugins", "_plugins")
    elif name == "quarto":
        run(root, "quarto", "render", "--no-execute")
    return output
