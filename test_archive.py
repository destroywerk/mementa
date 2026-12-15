"""End-to-end API regression tests using a temporary family, HTTPS and synthetic audio."""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import http.client
import json
from pathlib import Path
import secrets
import ssl
import subprocess
import tempfile
import threading
import unittest
import uuid
from http.server import ThreadingHTTPServer

from archive import SpeechWorker, database, initialize, password_hash, reconcile
from receiver import Handler
from titles import suggest_title


class TestModels:
    def __init__(self):
        self.transcriptions = 0

    def transcribe(self, audio):
        self.transcriptions += 1
        return {"language": "en", "segments": [{"start": 0.0, "end": 2.0, "text": "Our garden.",
                                                 "words": [{"at": 0, "text": "Our"}, {"at": 1, "text": " garden."}]}]}

    def translate(self, original, target):
        return {"language": target, "segments": [{"start": 0.0, "end": 2.0, "text": "Nuestro jardín."}]}


class FamilyPortalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder = Path(self.tmp.name)
        initialize(self.folder)
        self.password = secrets.token_urlsafe(16)
        with database(self.folder) as db:
            db.execute("INSERT INTO members VALUES ('owner@example.org',?,'admin')", (password_hash(self.password),))
        subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1",
                        "-subj","/CN=localhost","-keyout",str(self.folder/"key.pem"),
                        "-out",str(self.folder/"cert.pem")],check=True,capture_output=True)
        ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version=ssl.TLSVersion.TLSv1_3
        ctx.load_cert_chain(self.folder/"cert.pem",self.folder/"key.pem")
        self.trust=ssl.create_default_context(cafile=str(self.folder/"cert.pem"))
        self.trust.hostname_checks_common_name=True
        self.server = ThreadingHTTPServer(("127.0.0.1",0),Handler)
        self.server.socket=ctx.wrap_socket(self.server.socket,server_side=True)
        self.server.is_https=True
        self.server.folder,self.server.family = self.folder,"Garden family"
        self.server.dummy_password=password_hash(secrets.token_urlsafe(18))
        self.server.worker=SpeechWorker(self.folder, TestModels())
        threading.Thread(target=self.server.serve_forever,daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, method, path, data=None, cookie=None, headers=None):
        h={"X-Mementa-Action":"portal", **(headers or {})}
        if cookie:
            h["Cookie"]=cookie
        if isinstance(data,dict):
            data=json.dumps(data).encode()
            h["Content-Type"]="application/json"
        with closing(http.client.HTTPSConnection("localhost",self.server.server_port,context=self.trust)) as conn:
            conn.request(method,path,body=data,headers=h)
            result=conn.getresponse()
            body=result.read()
            if result.getheader("Content-Type")=="application/json":
                body=json.loads(body)
            return result.status,body,result.headers

    def owner(self):
        status,_,headers=self.request("POST","/api/login",{"email":"OWNER@example.org","password":self.password})
        self.assertEqual(status,200)
        self.assertIn("HttpOnly",headers["Set-Cookie"])
        self.assertIn("Secure",headers["Set-Cookie"])
        return headers["Set-Cookie"].split(";")[0]

    def test_pair_upload_search_play_translate_edit_delete(self):
        owner=self.owner()
        self.assertEqual(self.request("GET","/api/memories")[0],401)
        code=self.request("POST","/api/pairing",cookie=owner)[1]["code"]
        self.assertRegex(code,r"^\d{6}$")
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies=list(pool.map(lambda _:self.request("POST","/v1/pair",{"code":code}),range(2)))
        self.assertEqual(sorted(r[0] for r in replies),[200,403])
        paired=next(r[1] for r in replies if r[0]==200)
        self.assertEqual(paired["family"],"Garden family")
        device={"Authorization":"Bearer "+paired["token"]}
        mid=str(uuid.uuid4())
        meta={"id":mid.upper(),"title":"The garden","tags":["Family"],"duration":2,"created":"2026-12-15T12:00:00Z"}
        def upload(audio=b"sample-audio"):
            headers={**device,"X-Mementa-Metadata":base64.b64encode(json.dumps(meta).encode()).decode()}
            return self.request("PUT","/v1/memories/"+mid.upper(),audio,headers=headers)[0]
        self.assertEqual(upload(),200)
        worker=self.server.worker
        worker.process(worker.next_job())
        lookup = {"recordings": {mid: hashlib.sha256(b"sample-audio").hexdigest()}}
        self.assertEqual(self.request("POST", "/v1/transcripts", lookup)[0], 401)
        self.assertEqual(self.request("POST", "/v1/transcripts", {"recordings": {mid: "0"*64}}, headers=device)[1]["recordings"], {})
        self.assertEqual(self.request("POST", "/v1/transcripts", lookup, headers=device)[1]["recordings"][mid]["original"]["text"], "Our garden.")

        self.assertIn("Our garden",self.request("GET","/api/memories",cookie=owner)[1]["memories"][0]["versions"]["original"]["text"])
        path="/api/memories/"+mid
        status,content,h=self.request("GET",path+"/audio",cookie=owner,headers={"Range":"bytes=2-5"})
        self.assertEqual((status,content),(206,b"mple"))
        self.assertEqual(h["Content-Range"],"bytes 2-5/12")
        device_path = "/v1/memories/" + mid + "/versions"
        self.assertEqual(self.request("POST", device_path, {"target":"es", "fingerprint":"0"*64}, headers=device)[0], 404)
        self.assertEqual(self.request("POST", device_path, {"target":"es", "fingerprint":lookup["recordings"][mid]}, headers=device)[0], 202)
        worker.process(worker.next_job())
        synced = self.request("POST", "/v1/transcripts", {**lookup, "known":{mid:["original"]}}, headers=device)[1]["recordings"][mid]
        self.assertNotIn("text", synced["original"])
        self.assertEqual(synced["es"]["text"], "Nuestro jardín.")
        versions=self.request("GET",path,cookie=owner)[1]["versions"]
        self.assertEqual(versions["es"]["segments"][0]["text"],"Nuestro jardín.")
        meta.update(title="My garden",tags=["Childhood"])
        self.assertEqual(upload(),200)
        self.assertIsNone(worker.next_job())
        self.assertEqual(self.request("GET",path,cookie=owner)[1]["title"],"My garden")
        self.assertEqual(self.request("GET",path,cookie=owner)[1]["versions"]["es"]["state"],"ready")
        self.assertEqual(upload(b"different-audio"),200)
        self.assertNotIn("es",self.request("GET",path,cookie=owner)[1]["versions"])
        stale=worker.next_job()
        self.assertEqual(self.request("DELETE",path,cookie=owner)[0],200)
        worker.process(stale)
        self.assertEqual(upload(),200)  # A delayed iPhone retry must not resurrect a deletion.
        reconcile(self.folder)
        self.assertEqual(self.request("GET","/api/memories",cookie=owner)[1]["memories"],[])
        self.assertEqual(self.request("GET",path+"/audio",cookie=owner)[0],404)

    def test_subject_title_uses_the_recorded_language(self):
        self.assertEqual(suggest_title([{"text": "Um, I remember the garden behind our house."}]), "The garden behind our house")
        self.assertEqual(suggest_title([{"text": "Pamiętam lato w Warszawie."}]), "Lato w Warszawie")
        self.assertIsNone(suggest_title([{"text": "Um."}]))

    def test_first_owner_only_on_loopback(self):
        with database(self.folder) as db:
            db.execute("DELETE FROM members")
        self.assertNotEqual(self.request("GET","/api/setup")[0],200)
        self.server.is_https=False
        self.assertEqual(self.request("GET","/api/setup")[1],{"available":True})
        self.assertEqual(self.request("GET","/api/setup",headers={"Host":"example.org"})[0],403)
        member={"email":"new-owner@example.org","password":secrets.token_urlsafe(16)}
        self.assertEqual(self.request("POST","/api/setup",member)[0],200)
        self.assertEqual(self.request("GET","/api/setup")[1],{"available":False})
        self.assertEqual(self.request("POST","/api/setup",member)[0],403)

    def test_invited_listener_and_web_assets(self):
        owner=self.owner()
        for path in ["/","/portal.js","/portal.css","/art.jpg","/wordmark.svg"]:
            self.assertEqual(self.request("GET",path)[0],200)
        self.assertEqual(self.request("POST","/api/invitations",cookie=owner,headers={"X-Mementa-Action":""})[0],403)
        invite=self.request("POST","/api/invitations",cookie=owner)[1]["invite"]
        data={"email":"listener@example.org","password":secrets.token_urlsafe(16),"invite":invite}
        status,_,header=self.request("POST","/api/join",data)
        self.assertEqual(status,200)
        listener=header["Set-Cookie"].split(";")[0]
        self.assertEqual(self.request("POST","/api/join",data)[0],403)
        self.assertEqual(self.request("GET","/api/session",cookie=listener)[1]["member"]["role"],"listener")
        self.assertEqual(self.request("GET","/api/memories",cookie=listener)[0],200)
        self.assertEqual(self.request("POST","/api/pairing",cookie=listener)[0],403)
        self.assertEqual(self.request("POST","/api/logout",cookie=listener)[0],200)
        self.assertEqual(self.request("GET","/api/session",cookie=listener)[0],401)


if __name__ == "__main__":
    unittest.main()
