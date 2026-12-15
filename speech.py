"""Local speech processing. Models are downloaded explicitly during setup."""
import json
import os
from pathlib import Path

LANGUAGES = {"en": "English", "pl": "Polish", "es": "Spanish", "fr": "French", "de": "German"}


def configure(folder):
    root = folder / "models"
    # Keep the archive's models and package metadata together across service restarts.
    os.environ["ARGOS_PACKAGES_DIR"] = str(root / "translation")
    os.environ["XDG_DATA_HOME"] = str(root / "data")
    os.environ["XDG_CONFIG_HOME"] = str(root / "config")
    os.environ["XDG_CACHE_HOME"] = str(root / "cache")
    os.environ["HF_HOME"] = str(root / "cache" / "huggingface")
    os.environ["ARGOS_MODEL_PROVIDER"] = "OPENNMT"
    os.environ["ARGOS_CHUNK_TYPE"] = "DEFAULT"
    os.environ["ARGOS_INTRA_THREADS"] = "2"
    os.environ["STANZA_RESOURCES_DIR"] = str(root / "cache" / "stanza")
    return root


def prepare(folder, model_name, languages):
    """Fetch a multilingual Whisper model and both directions of the selected pairs."""
    root = configure(folder)
    from faster_whisper.utils import download_model
    import argostranslate.package as package

    download_model(model_name, output_dir=str(root / "whisper" / model_name))
    selected = {"en", *languages}
    if selected - LANGUAGES.keys():
        raise ValueError("Choose languages from " + ", ".join(LANGUAGES))
    pairs = [(a, b) for a in selected for b in selected if a != b and "en" in (a, b)]
    if pairs:
        package.update_package_index()
        available = {(p.from_code, p.to_code): p for p in package.get_available_packages()}
        installed = {(p.from_code, p.to_code) for p in package.get_installed_packages()}
        for source, target in sorted(pairs):
            if (source, target) not in installed:
                if (source, target) not in available:
                    raise ValueError("Translation package unavailable for " + source + " → " + target)
                package.install_from_path(available[source, target].download())
    path = root / "speech.json"
    temporary = path.with_suffix(".new")
    temporary.write_text(json.dumps({"model": model_name}), encoding="utf8")
    temporary.replace(path)


class ModelUnavailable(Exception):
    pass


class LocalModels:
    def __init__(self, folder):
        self.root = configure(folder)
        self.whisper = None

    def transcribe(self, audio):
        config = self.root / "speech.json"
        if not config.exists():
            raise ModelUnavailable("The archive owner needs to install the speech model.")
        try:
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise ModelUnavailable("The archive owner needs to install the speech software.") from exc
        if self.whisper is None:
            name = json.loads(config.read_text())["model"]
            self.whisper = WhisperModel(str(self.root / "whisper" / name), device="cpu",
                                        compute_type="int8", cpu_threads=4, local_files_only=True)
        segments, info = self.whisper.transcribe(str(audio), beam_size=3, word_timestamps=True, vad_filter=True)
        return {"language": info.language, "segments": [
            {"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip(),
             "words": [{"at": round(w.start, 2), "text": w.word} for w in (s.words or [])]}
            for s in segments if s.text.strip()
        ]}

    def translate(self, transcript, target):
        try:
            import ctranslate2
            from argostranslate.package import get_installed_packages
        except ImportError as exc:
            raise ModelUnavailable("The archive owner needs to install the translation software.") from exc
        source = transcript["language"]
        if source == target:
            return transcript
        packages = {(p.from_code, p.to_code): p for p in get_installed_packages() if p.type == "translate"}
        route = [(source, target)] if (source, target) in packages else [(source, "en"), ("en", target)]
        if any(pair not in packages for pair in route):
            raise ModelUnavailable("The archive owner needs a translation model for " + source + " → " + target + ".")
        segments = [{"start": s["start"], "end": s["end"], "text": s["text"]} for s in transcript["segments"]]
        # Whisper's time-aligned segments are already short. Decode those units with
        # the Argos package's own tokenizer, keeping their original audio timestamps.
        for pair in route:
            pkg = packages[pair]
            engine = ctranslate2.Translator(str(pkg.package_path / "model"), device="cpu", intra_threads=2)
            for segment in segments:
                tokens = pkg.tokenizer.encode(segment["text"])
                prefix = [[pkg.target_prefix]] if pkg.target_prefix else None
                translated = engine.translate_batch([tokens], target_prefix=prefix,
                                                    replace_unknowns=True, beam_size=4)[0]
                words = translated.hypotheses[0]
                if pkg.target_prefix and words and words[0] == pkg.target_prefix:
                    words = words[1:]
                segment["text"] = pkg.tokenizer.decode(words).strip()
        return {"language": target, "segments": segments}
