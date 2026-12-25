#!/usr/bin/env python3
"""Stage two pinned official Linux x64 CLI archives; never execute vendor code."""
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile

MAX_ARCHIVE=512*1024*1024
MAX_FILE=512*1024*1024
MAX_TOTAL=2*1024*1024*1024
MAX_ENTRIES=49_000
SAFE_PART=re.compile(r"^[A-Za-z0-9_.@+-]+$")
SHA256=re.compile(r"^[a-f0-9]{64}$")
GOOSE_SHA256="a0a1f491f9adf74ed78ba81c0b75465aac3d7ff41dade4ff38c818336ad36b00"
HOSTS={"goose":"1.64.0","claude":"2.1.358"}

def require(ok, message):
    if not ok:
        raise ValueError(message)

def hash_archive(path, host, expected_sha, publisher):
    require(host in HOSTS and SHA256.fullmatch(expected_sha), "unreviewed vendor identity")
    require(path.is_file() and not path.is_symlink() and path.stat().st_nlink==1 and 0<path.stat().st_size<=MAX_ARCHIVE, "unsafe vendor archive")
    sha256=hashlib.sha256()
    sha512=hashlib.sha512()
    with path.open("rb") as stream:
        while chunk:=stream.read(65536):
            sha256.update(chunk)
            sha512.update(chunk)
    actual=sha256.hexdigest()
    require(actual==expected_sha, "vendor archive SHA256 mismatch")
    if host=="goose":
        require(actual==GOOSE_SHA256 and publisher==GOOSE_SHA256, "official Goose publisher digest mismatch")
    else:
        require(re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==",publisher) and "sha512-"+base64.b64encode(sha512.digest()).decode()==publisher, "reviewed npm publisher integrity mismatch")
    return actual

def safe_name(name):
    if name.startswith("./"):
        name=name[2:]
    name=name.rstrip("/")
    parts=name.split("/")
    require(bool(name) and not name.startswith("/") and len(parts)<=24 and all(SAFE_PART.fullmatch(x) and x not in (".","..") for x in parts), "unsafe vendor archive path")
    return PurePosixPath(*parts)

def stage_archive(file, destination):
    require(destination.parent.is_dir() and destination.parent.resolve()==destination.parent and not destination.exists() and not destination.is_symlink(), "invalid fresh vendor destination")
    destination.mkdir(mode=0o700)
    entries=set()
    directory_modes={}
    total=0
    count=0
    with tarfile.open(file,"r|gz") as archive:
        for member in archive:
            count+=1
            require(count<=MAX_ENTRIES,"vendor archive entry count exceeded")
            if member.isdir() and member.name in (".","./"):
                continue
            relative=safe_name(member.name)
            require(relative not in entries,"duplicate vendor archive member")
            entries.add(relative)
            mode=member.mode
            require((mode&~0o777)==0 and mode&0o022==0,"unsafe vendor archive mode")
            target=destination.joinpath(*relative.parts)
            # Created paths only, no links accepted from the archive and no
            # external destination selected by archive metadata.
            target.parent.mkdir(parents=True,exist_ok=True,mode=0o755)
            require(target.parent.resolve()==target.parent,"vendor archive parent changed")
            if member.isdir():
                require(not target.exists() or target.is_dir(),"vendor archive path conflict")
                target.mkdir(exist_ok=True,mode=0o755)
                directory_modes[target]=mode
                continue
            require(member.type in (tarfile.REGTYPE,tarfile.AREGTYPE) and 0<=member.size<=MAX_FILE,"linked, special or oversized vendor archive member")
            total+=member.size
            require(total<=MAX_TOTAL,"vendor archive size exceeded")
            source=archive.extractfile(member)
            require(source is not None,"missing vendor file stream")
            descriptor=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
            with source,os.fdopen(descriptor,"wb") as stream:
                remaining=member.size
                while remaining:
                    data=source.read(min(65536,remaining))
                    require(bool(data),"vendor archive member truncated")
                    stream.write(data)
                    remaining-=len(data)
                require(not source.read(1),"vendor archive member exceeds declared size")
                os.fchmod(stream.fileno(),mode)
    for directory,mode in sorted(directory_modes.items(),key=lambda row:len(row[0].parts),reverse=True):
        directory.chmod(mode)
    require(entries and total>0,"empty vendor archive")
    # An approved archive hash is checked before decoding; a reviewer must
    # separately approve the complete resulting tree and executable hash.
    return {"archiveMembers":len(entries),"uncompressedFileBytes":total}

def main():
    require(len(sys.argv)==6,"usage: HOST ARCHIVE DESTINATION ARCHIVE_SHA256 PUBLISHER_INTEGRITY")
    _,host,archive,destination,expected,publisher=sys.argv
    archive=Path(archive)
    destination=Path(destination)
    require(host in HOSTS and destination.name==host+"-"+HOSTS[host],"unknown vendor destination")
    actual=hash_archive(archive,host,expected,publisher)
    stats=stage_archive(archive,destination)
    print(json.dumps({"host":host,"version":HOSTS[host],"archiveSha256":actual,"publisherIntegrity":publisher,**stats,"execution":"not-observed"}))

if __name__=="__main__":
    try:
        main()
    except Exception:
        # Never print archive paths, metadata or arbitrary exception contents.
        print("Native host archive intake refused; no vendor execution occurred.",file=sys.stderr)
        raise SystemExit(1)
