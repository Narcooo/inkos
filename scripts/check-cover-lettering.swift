// macOS acceptance utility: swift scripts/check-cover-lettering.swift cover.png expectation.json
// Coordinates are normalized from the top left. A missing OCR match requires a visual read.
import Foundation
import Vision
import ImageIO
import CryptoKit

struct Region: Codable {
    let x: Double, y: Double, width: Double, height: Double
    func contains(_ rect: CGRect) -> Bool {
        CGRect(x: x, y: y, width: width, height: height).contains(CGPoint(x: rect.midX, y: 1 - rect.midY))
    }
}

struct NumericField: Decodable {
    let region: Region
    let allowed: [String]
}

struct Expectation: Decodable {
    let title: String
    let inscriptions: [String]?
    let numericField: NumericField?
}

struct Match: Encodable {
    let expected: String
    let observed: Bool
}

struct Report: Encodable {
    let imageSHA256: String
    let width: Int
    let height: Int
    let status: String
    let title: Match
    let inscriptions: [Match]
    let fieldNumbers: [String]?
    let unverifiedFieldNumbers: [String]?
}

struct CheckError: Error {
    let code: String
    init(_ code: String) { self.code = code }
}

func normalized(_ text: String) -> String {
    text.precomposedStringWithCompatibilityMapping.components(separatedBy: .whitespacesAndNewlines).joined()
}

func inspect() throws -> Report {
    guard CommandLine.arguments.count == 3 else { throw CheckError("COVER_OCR_ARGUMENTS_REQUIRED") }
    let bytes = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
    let spec = try JSONDecoder().decode(Expectation.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2])))
    let inscriptions = spec.inscriptions ?? []
    guard ([spec.title] + inscriptions).allSatisfy({ !normalized($0).isEmpty }) else { throw CheckError("COVER_OCR_EMPTY_LITERAL") }
    if let field = spec.numericField {
        let r = field.region
        guard r.x >= 0, r.y >= 0, r.width > 0, r.height > 0, r.x+r.width <= 1, r.y+r.height <= 1 else {
            throw CheckError("COVER_OCR_REGION_INVALID")
        }
    }
    guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          let frame = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw CheckError("COVER_OCR_IMAGE_UNREADABLE") }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    try VNImageRequestHandler(cgImage: frame).perform([request])
    let rows = (request.results ?? []).compactMap { observation -> (CGRect,String)? in
        guard let recognized = observation.topCandidates(1).first else { return nil }
        return (observation.boundingBox, recognized.string)
    }
    func match(_ literal: String) -> Match {
        let target = normalized(literal)
        // Vision returns reading order. Permit a title or inscription split across print lines.
        var found = false
        for i in rows.indices {
            var text = ""
            for row in rows[i...] {
                text += normalized(row.1)
                if text.contains(target) { found = true; break }
                if text.count > target.count * 2 { break }
            }
            if found { break }
        }
        return Match(expected: literal, observed: found)
    }
    let title = match(spec.title), required = inscriptions.map(match)
    var numbers: [String]?, unverified: [String]?
    if let field = spec.numericField, title.observed {
        let pattern = try NSRegularExpression(pattern: "[0-9]+(?:[.][0-9]+)?")
        var seen = Set<String>()
        for row in rows where field.region.contains(row.0) {
            let text = row.1.precomposedStringWithCompatibilityMapping as NSString
            for value in pattern.matches(in: text as String, range: NSRange(location: 0, length: text.length)) {
                seen.insert(text.substring(with: value.range))
            }
        }
        numbers = seen.sorted()
        unverified = seen.subtracting(field.allowed.map(normalized)).sorted()
    }
    let status: String
    if !title.observed || required.contains(where: { !$0.observed }) { status = "needs_visual_review" }
    else if let extra = unverified, !extra.isEmpty { status = "needs_source_review" }
    else if let values = numbers, values.isEmpty { status = "numeric_region_unread" }
    else { status = "requested_lettering_observed" }
    return Report(imageSHA256: SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined(),
        width: frame.width, height: frame.height, status: status, title: title, inscriptions: required,
        fieldNumbers: numbers, unverifiedFieldNumbers: unverified)
}

do {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let result = try inspect()
    FileHandle.standardOutput.write(try encoder.encode(result))
    FileHandle.standardOutput.write(Data([10]))
} catch {
    let reason = (error as? CheckError)?.code ?? "COVER_OCR_FAILED"
    FileHandle.standardError.write(Data((reason + " " + String(describing: error) + "\n").utf8))
    exit(1)
}
