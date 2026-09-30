/**
 * pptx/odt 解析（doc-engine）测试：直接测纯函数（构造样本 XML），
 * 验证文本抽取、顺序、标题层级、实体解码与自闭合段落容错。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parsePptxSlides } from '../dasep-doc-engine/src/parsers/pptx.ts'
import { parseOdtContentXml } from '../dasep-doc-engine/src/parsers/odt.ts'
import { decodeXmlEntities, stripXmlTags, extractBlocks } from '../dasep-doc-engine/src/parsers/xml-text.ts'

describe('pptx 解析（纯函数 parsePptxSlides）', () => {
    const slide = (n: number, paragraphs: string[]): { name: string; xml: string } => ({
        name: `ppt/slides/slide${n}.xml`,
        xml: `<?xml version="1.0"?><p:sld><p:cSld><p:spTree>${paragraphs.join('')}</p:spTree></p:cSld></p:sld>`,
    })

    it('抽取每张 slide 的 <a:t> 文本，按 slide 序号分节输出', () => {
        const s1 = slide(1, ['<a:p><a:r><a:t>标题页</a:t></a:r></a:p>'])
        const s2 = slide(2, [
            '<a:p><a:r><a:t>要点一</a:t></a:r></a:p>',
            '<a:p><a:r><a:t>要点二</a:t></a:r></a:p>',
        ])
        const md = parsePptxSlides([s2, s1]) // 乱序传入也应按序号排
        assert.ok(md.includes('## 幻灯片 1\n\n标题页'))
        assert.ok(md.includes('## 幻灯片 2\n\n要点一\n\n要点二'))
        assert.ok(md.indexOf('## 幻灯片 1') < md.indexOf('## 幻灯片 2'))
    })

    it('段落内多个 <a:t> 拼接成一行（断词分段）；空段落忽略', () => {
        const s = slide(1, [
            '<a:p><a:r><a:t>Hello</a:t></a:r><a:r><a:t> World</a:t></a:r></a:p>',
            '<a:p/>', // 自闭合空段落
            '<a:p><a:r><a:t>第二行</a:t></a:r></a:p>',
        ])
        const md = parsePptxSlides([s])
        assert.ok(md.includes('Hello World'))
        assert.ok(md.includes('第二行'))
        assert.ok(!md.includes('undefined'))
    })

    it('实体解码：&amp; &lt; 等转回原文', () => {
        const s = slide(1, ['<a:p><a:r><a:t>R&amp;D &lt;创新&gt;</a:t></a:r></a:p>'])
        assert.ok(parsePptxSlides([s]).includes('R&D <创新>'))
    })

    it('无 slide 或全部为空 → 显式空文案', () => {
        assert.equal(parsePptxSlides([]), '（空演示文稿）')
        assert.equal(parsePptxSlides([slide(1, [])]), '（空演示文稿）')
    })
})

describe('odt 解析（纯函数 parseOdtContentXml）', () => {
    const wrap = (body: string): string =>
        `<?xml version="1.0"?><office:document-content><office:body><office:text>${body}</office:text></office:body></office:document-content>`

    it('标题转 markdown 标题（按 outline-level），段落转正文', () => {
        const xml = wrap(
            '<text:h text:outline-level="1">一级标题</text:h>' +
            '<text:h text:outline-level="2">二级标题</text:h>' +
            '<text:p><text:span>正文第一段</text:span></text:p>' +
            '<text:p>正文第二段</text:p>',
        )
        const md = parseOdtContentXml(xml)
        assert.ok(md.includes('# 一级标题'))
        assert.ok(md.includes('## 二级标题'))
        assert.ok(md.includes('正文第一段'))
        assert.ok(md.includes('正文第二段'))
    })

    it('标题组在前、段落组在后（便于结构感知切片）；空段落/自闭合忽略', () => {
        const xml = wrap(
            '<text:p>先段落</text:p>' +
            '<text:h text:outline-level="1">后标题</text:h>' +
            '<text:p/>',
        )
        const md = parseOdtContentXml(xml)
        assert.ok(md.indexOf('# 后标题') < md.indexOf('先段落'))
        assert.ok(!md.includes('null'))
    })

    it('实体解码与标签剥离正确', () => {
        const xml = wrap('<text:p>A &amp; B &lt;tag&gt;</text:p>')
        assert.ok(parseOdtContentXml(xml).includes('A & B <tag>'))
    })

    it('空文档 → 显式空文案', () => {
        assert.equal(parseOdtContentXml(wrap('')), '（空文本文档）')
    })
})

describe('xml-text 共享辅助', () => {
    it('decodeXmlEntities 处理全部预定义实体与数字实体', () => {
        assert.equal(decodeXmlEntities('&amp;&lt;&gt;&quot;&apos;&#65;&#x42;'), '&<>"\'AB')
    })
    it('stripXmlTags 去标签并解码', () => {
        assert.equal(stripXmlTags('<a:t>Hi &amp; bye</a:t>'), 'Hi & bye')
    })
    it('extractBlocks 按块提取、忽略空块', () => {
        const blocks = extractBlocks('<text:p>一</text:p><text:p>  </text:p><text:p>二</text:p>', 'text:p')
        assert.deepEqual(blocks, ['一', '二'])
    })
})
