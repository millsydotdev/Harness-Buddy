#!/usr/bin/env python3
"""Authored inert tar fixtures for the native-host intake; never launch a host."""
import hashlib
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest

spec=importlib.util.spec_from_file_location("prepare_native_host_archive",Path(__file__).with_name("prepare-native-host-archive.py"))
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class Intake(unittest.TestCase):
    def archive(self, root, entries):
        path=root/"input.tar.gz"
        with tarfile.open(path,"w:gz") as archive:
            for name,kind,mode,data in entries:
                member=tarfile.TarInfo(name)
                member.type=kind
                member.mode=mode
                if kind==tarfile.REGTYPE:
                    member.size=len(data)
                    archive.addfile(member,io.BytesIO(data))
                elif kind in (tarfile.SYMTYPE,tarfile.LNKTYPE):
                    member.linkname=str(data)
                    archive.addfile(member)
                else:
                    archive.addfile(member)
        return path
    def test_exact_owned_file_and_no_execution(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work).resolve()
            data=b"authored inert executable marker"
            archive=self.archive(root,[("bin",tarfile.DIRTYPE,0o755,b""),("bin/goose",tarfile.REGTYPE,0o755,data)])
            result=module.stage_archive(archive,root/"vendor")
            self.assertEqual(result,{"archiveMembers":2,"uncompressedFileBytes":len(data)})
            self.assertEqual((root/"vendor/bin/goose").read_bytes(),data)
            self.assertEqual((root/"vendor/bin/goose").stat().st_mode&0o777,0o755)
            sha=hashlib.sha256(archive.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError,"official Goose"):
                module.hash_archive(archive,"goose",sha,sha)
    def test_unsafe_members_refuse(self):
        entries=[
            [("../escape",tarfile.REGTYPE,0o600,b"x")],
            [("/outside",tarfile.REGTYPE,0o600,b"x")],
            [("alias",tarfile.SYMTYPE,0o777,"outside")],
            [("copy",tarfile.LNKTYPE,0o600,"outside")],
            [("fifo",tarfile.FIFOTYPE,0o600,b"")],
            [("unsafe",tarfile.REGTYPE,0o666,b"x")],
            [("duplicate",tarfile.REGTYPE,0o600,b"x"),("duplicate",tarfile.REGTYPE,0o600,b"y")]
        ]
        for rows in entries:
            with self.subTest(rows=rows),tempfile.TemporaryDirectory() as work:
                root=Path(work).resolve()
                archive=self.archive(root,rows)
                with self.assertRaises(ValueError):
                    module.stage_archive(archive,root/"vendor")
                self.assertFalse((root/"escape").exists())

if __name__=="__main__":
    unittest.main()
