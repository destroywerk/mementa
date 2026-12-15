"""Choose a short, verbatim subject from the family's own words."""
from collections import Counter
import re

FILLER = re.compile(r"^(?:(?:well|um+|uh+|you know|okay|hello|bon|alors|bueno|pues|also|ähm|no więc|hmm)[, !.]+|(?:I (?:want to (?:talk|tell you) about|remember)|je me souviens de|recuerdo|pamiętam|ich erinnere mich an)\s+)", re.I)
STOP = set("""a an and are as at be but by for from had he her his i in is it me my of on or she so that the their there they this to was we were with you
de la le les un une et en des du je que qui nous dans il elle y el los las una mi mis con por para fue que yo
der die das ein eine und im den ich es zu war wir mit jak w z i na do to tak się że ja nie ten była""".split())


def suggest_title(segments):
    text = " ".join(s["text"].strip() for s in segments[:32])
    phrases = []
    for clause in re.split(r"[.!?;:\n]+|\s+[—–]\s+", text):
        clean = clause.strip(" ,…–—\t")
        while FILLER.match(clean):
            clean = FILLER.sub("", clean, count=1)
        words = clean.split()
        if len(words) > 9:
            # Prefer a natural phrase boundary when a sentence is too long for a card.
            clean = re.split(r",|\s+(?:because|when|while|parce que|porque|weil|ponieważ)\s+", clean, maxsplit=1, flags=re.I)[0]
        words = clean.split()[:9]
        while words and words[-1].casefold().strip(",") in STOP:
            words.pop()
        phrase = " ".join(words).strip(" ,…–—")
        keywords = {w for w in re.findall(r"[^\W\d_]+", phrase.casefold()) if len(w) > 2 and w not in STOP}
        if phrase and keywords:
            phrases.append((phrase, keywords))
    frequency = Counter(word for _, words in phrases for word in words)
    if not phrases:
        return None
    def rank(item):
        index, (phrase, words) = item
        return sum(min(frequency[w], 3) for w in words) / (len(phrase.split()) ** 0.65) + 1 / (1 + index)
    _, (phrase, _) = max(enumerate(phrases), key=rank)
    return phrase[:1].upper() + phrase[1:]
