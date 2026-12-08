"""Generate a synthetic library: python3 gen_library.py OUT_DIR BASE.mp3 [SONGS]

BASE.mp3 is any short MP3 *without* an ID3 tag, e.g.
  ffmpeg -f lavfi -i sine=duration=3 -ac 1 -b:a 64k -id3v2_version 0 -write_xing 0 base.mp3
Default 52,000 songs = 5,200 albums x 10 tracks over 2,000 artists, mixed Chinese/English tags.
"""
import os, random, sys
from common import MARKER, write_mp3

out, base = sys.argv[1], open(sys.argv[2], "rb").read()
songs = int(sys.argv[3]) if len(sys.argv) > 3 else 52000
albums, artists_n = songs // 10, max(1, songs // 26)
random.seed(42)
fam, giv = "王李张刘陈杨黄赵周吴徐孙马朱胡林郭何高罗", "伟芳娜敏静丽强磊洋艳勇军杰娟涛明超秀霞平"
en1 = ["Blue", "Silent", "Neon", "Golden", "Midnight", "Paper", "Velvet", "Electric", "Lonely", "Wild"]
en2 = ["Rivers", "Echoes", "Pilots", "Gardens", "Machines", "Tigers", "Lanterns", "Waves", "Kings", "Hearts"]
words = ["夜", "光", "海", "风", "雨", "梦", "城", "路", "星", "花", "Love", "Road", "Fire", "Rain", "Light", "Home", "Dream", "Night"]
genres = ["Pop", "Rock", "Jazz", "Classical", "Folk", "Electronic", "Hip-Hop", "民谣", "流行", "古典", "摇滚"]
artists = [(random.choice(fam) + random.choice(giv) + random.choice(giv) + str(i)) if i % 2
           else f"The {random.choice(en1)} {random.choice(en2)} {i}" for i in range(artists_n)]
safe = lambda s: s.replace("/", "_")
for a in range(albums):
    artist = artists[a % artists_n]
    album = "".join(random.choice(words) for _ in range(random.randint(1, 3))) + f" Vol.{a}"
    year, genre = str(random.randint(1970, 2026)), random.choice(genres)
    for t in range(1, 11):
        title = "".join(random.choice(words) for _ in range(random.randint(1, 4))) + f" {a}-{t}"
        write_mp3(os.path.join(out, safe(artist), safe(album), f"{t:02d} {safe(title)}.mp3"),
                  base, title, artist, album, t, year, genre)
open(os.path.join(out, MARKER), "w").write("synthetic library; manage_test.py may modify it\n")
print(f"songs={albums * 10} albums={albums} artists={artists_n} -> {out}")
