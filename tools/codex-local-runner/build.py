"""构建本机离线 Codex 运行器。构建上下文只有固定版本二进制与入口脚本。"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
from tempfile import TemporaryDirectory

VERSION = "0.173.0-alpha.4"
PACKAGES = {
    "arm64": ("aarch64-unknown-linux-musl",
              "EuA1DXuuDtr3GwO0WKWsLwxovMlxLhEYFKC04QKqLhBnCP72S9y26G8uhSQRWyoCyx3XXljqjvQEIpj8ehRn8w=="),
    "amd64": ("x86_64-unknown-linux-musl",
              "IqOPMfsLtIiqyDd5cly4rJRl56ixGvdc0rHfzS5cjlzXsFQ6WQlVzpe8UzJ0dfCyixynlssrg94qSm/86Eq15Q=="),
}


def build(package, architecture, docker, socket):
    binary_platform, expected = PACKAGES[architecture]
    if not socket.is_absolute() or not socket.is_socket() or not docker.is_absolute():
        raise ValueError("LOCAL_DOCKER_REQUIRED")
    with package.open("rb") as raw:
        got = base64.b64encode(hashlib.file_digest(raw, "sha512").digest()).decode()
        if got != expected:
            raise ValueError("CODEX_PACKAGE_DIGEST_MISMATCH")
        raw.seek(0)
        with tarfile.open(fileobj=raw) as archive, TemporaryDirectory(prefix="egap-codex-build-") as directory:
            context = Path(directory)
            member = archive.getmember(f"package/vendor/{binary_platform}/bin/codex")
            if not member.isfile() or not 0 < member.size < 400 * 1024 * 1024:
                raise ValueError("CODEX_PACKAGE_BINARY_INVALID")
            with archive.extractfile(member) as source, (context / "codex").open("wb") as target:
                shutil.copyfileobj(source, target)
            here = Path(__file__).resolve().parent
            for name in ("runner.py", "Dockerfile"):
                shutil.copyfile(here / name, context / name)
            tag = f"egap-codex-local:{VERSION}-{architecture}"
            command = [str(docker), "--host", "unix://" + str(socket)]
            subprocess.run([*command, "build", "--network", "none", "--pull=false", "--platform", f"linux/{architecture}",
                            "--tag", tag, "--quiet", str(context)], check=True, capture_output=True, timeout=120)
            image = subprocess.check_output([*command, "image", "inspect", "--format", "{{.Id}}", tag], text=True, timeout=10).strip()
        return {"image_id": image, "codex_version": VERSION, "architecture": architecture, "package_sha512": got}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--architecture", choices=PACKAGES, required=True)
    parser.add_argument("--docker", type=Path, required=True)
    parser.add_argument("--socket", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(build(args.package, args.architecture, args.docker, args.socket)))
    except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.SubprocessError) as error:
        error_code = str(error) if isinstance(error, ValueError) else "CODEX_IMAGE_BUILD_UNAVAILABLE"
        parser.exit(2, error_code + "\n")
