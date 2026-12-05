#!/usr/bin/env bash
# Builds the .docx fixtures for tests/documents/docx-extraction.test.ts from plain OOXML, so every byte of
# them is reviewable here. Usage: bash tests/fixtures/docx/make-fixtures.sh   (needs `zip`)
#   rich.docx     heading, paragraph, bulleted + numbered lists, a 2x2 table, accented and non-Latin text
#   control.docx  a paragraph holding U+0001 (sanitizeText must remove it)
#   external-links.docx  pictures and a hyperlink whose targets are outside the file (http and file:)
#   empty.docx    a valid Word document with no text
#   not-docx.docx a valid zip that is not a Word document (a renamed .zip)
#   word97.docx   a Word 97-2003 compound file (signature + a "WordDocument" directory name) renamed to .docx
#   other-cfb.docx a compound file that is not Word (an Excel 97 "Workbook" stream), renamed to .docx
#   doc-mentions-encrypted.docx a .doc holding an "EncryptedPackage" name, even with a length field, off the 128-byte
#                 entry slots (body text; must still get the .doc message)
#   xls-mentions-word.docx an Excel 97 file whose cell text "WordDocument" starts exactly where an entry could
#                 (only the entry's name-length field tells them apart; must not get the .doc message)
#   rtf.docx      an RTF document renamed to .docx (many ".doc" files are really RTF)
#   bad-xml.docx  a .docx whose word/document.xml is cut off mid-element
#   encrypted.docx NOT built here: rich.docx encrypted by msoffcrypto-tool (a real password-protected .docx, which
#                 Office stores in a compound file with EncryptionInfo/EncryptedPackage streams)
#   truncated.docx the first half of rich.docx
set -euo pipefail
OUT="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

common() { # $1 = dir
  mkdir -p "$1/_rels" "$1/word/_rels"
  cat > "$1/[Content_Types].xml" <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>
XML
  cat > "$1/_rels/.rels" <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>
XML
  cat > "$1/word/_rels/document.xml.rels" <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
</Relationships>
XML
  cat > "$1/word/numbering.xml" <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>
XML
}

p()    { printf '<w:p><w:r><w:t xml:space="preserve">%s</w:t></w:r></w:p>' "$1"; }
head1(){ printf '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>%s</w:t></w:r></w:p>' "$1"; }
li()   { printf '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="%s"/></w:numPr></w:pPr><w:r><w:t>%s</w:t></w:r></w:p>' "$1" "$2"; }
cell() { printf '<w:tc><w:p><w:r><w:t>%s</w:t></w:r></w:p></w:tc>' "$1"; }
doc()  { # $1 = dir, $2 = body xml
  printf '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>%s</w:body></w:document>\n' "$2" > "$1/word/document.xml"
}
pack() { # $1 = dir, $2 = output name
  rm -f "$OUT/$2"
  (cd "$1" && zip -X -q -r "$OUT/$2" '[Content_Types].xml' _rels word)
}

R="$WORK/rich"; common "$R"
doc "$R" "$(head1 'Résumé des résultats')$(p 'Größe, naïve café, Ελληνικά, 日本語 and 🎉 in one paragraph.')$(li 1 'First bullet')$(li 1 'Second bullet')$(li 2 'Step one')$(li 2 'Step two')<w:tbl>$(printf '<w:tr>%s%s</w:tr>' "$(cell 'Cell A1')" "$(cell 'Cell B1')")$(printf '<w:tr>%s%s</w:tr>' "$(cell 'Cell A2')" "$(cell 'Cell B2')")</w:tbl>$(p 'Closing paragraph.')"
pack "$R" rich.docx

C="$WORK/control"; common "$C"
doc "$C" "$(p 'Before&#x1;After')"
pack "$C" control.docx

# An inline picture and a hyperlink whose targets are outside the file; extraction must never fetch or open them
X="$WORK/external"; common "$X"
cat > "$X/word/_rels/document.xml.rels" <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="http://docx-probe.invalid/leak.png" TargetMode="External"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="file:///etc/passwd" TargetMode="External"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="http://docx-probe.invalid/link" TargetMode="External"/>
</Relationships>
XML
pic() { # $1 = relationship id
  printf '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="1" cy="1"/><wp:docPr id="1" name="p"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:link="%s"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' "$1"
}
doc "$X" "$(p 'Text before the pictures.')$(pic rId2)$(pic rId3)<w:p><w:hyperlink xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\" r:id=\"rId4\"><w:r><w:t>Linked text</w:t></w:r></w:hyperlink></w:p>"
pack "$X" external-links.docx

E="$WORK/empty"; common "$E"
doc "$E" '<w:p/>'
pack "$E" empty.docx

N="$WORK/notdocx"; mkdir -p "$N"; printf 'hello\n' > "$N/hello.txt"
rm -f "$OUT/not-docx.docx"; (cd "$N" && zip -X -q "$OUT/not-docx.docx" hello.txt)

# Compound File Binary: the signature, the rest of a 512-byte header, then one 128-byte directory entry (name in
# UTF-16LE, padded to 64 bytes, then the name's byte length incl. NUL as uint16 LE), then optional body text in UTF-16LE
# at an offset that does not start an entry (Word keeps body text this way)
cfb() { # $1 = output, $2 = stream name, $3 = body text (optional), $4 = body layout: aligned | entry-shaped
  local f="$OUT/$1"
  printf '\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1' > "$f"; head -c 504 /dev/zero >> "$f"
  entry "$f" "$2"
  case "${4:-}" in
    aligned) printf '%s' "$3" | iconv -f UTF-8 -t UTF-16LE >> "$f" ;;               # starts an entry slot, no length
    entry-shaped) head -c 2 /dev/zero >> "$f"; entry "$f" "$3" ;;                     # a whole entry, off the slots
  esac
  head -c 256 /dev/zero >> "$f"
}
entry() { # $1 = file, $2 = name: 64 bytes of UTF-16LE name, uint16 LE byte length incl. NUL, 62 bytes
  local len=$(( (${#2} + 1) * 2 ))
  printf '%s' "$2" | iconv -f ASCII -t UTF-16LE >> "$1"; head -c $(( 64 - ${#2} * 2 )) /dev/zero >> "$1"
  printf "\\x$(printf %02x $(( len % 256 )))\\x$(printf %02x $(( len / 256 )))" >> "$1"; head -c 62 /dev/zero >> "$1"
}
cfb word97.docx WordDocument
cfb other-cfb.docx Workbook
cfb doc-mentions-encrypted.docx WordDocument EncryptedPackage entry-shaped
cfb xls-mentions-word.docx Workbook 'WordDocument' aligned

printf '{\\rtf1\\ansi Hello from RTF\\par}\n' > "$OUT/rtf.docx"

B="$WORK/badxml"; common "$B"
printf '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>cut off' > "$B/word/document.xml"
pack "$B" bad-xml.docx

SIZE=$(wc -c < "$OUT/rich.docx"); head -c $((SIZE / 2)) "$OUT/rich.docx" > "$OUT/truncated.docx"
echo "fixtures written to $OUT"
