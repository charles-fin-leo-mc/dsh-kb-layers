"""Build a .docx rich enough to prove the legacy .doc reader works.

Test fixture only: the plugin never calls Word, but Word is the only way to
produce a genuine Word 97-2003 binary on a machine that has Office.
"""
import os
import sys

import docx
from docx.shared import Pt

target = sys.argv[1]
document = docx.Document()
document.add_heading("第1章 概述", level=1)
document.add_paragraph("本手册规定了服务健康检查的执行周期与判定标准，适用于对外提供接口的在线服务。")
document.add_paragraph("检查分三类：上线检查、例行检查、故障后复查。")
document.add_heading("1.2 术语和定义", level=2)
document.add_paragraph("健康检查：周期性探测服务可用性并在异常时告警的自动化机制。")
document.add_heading("1.2.1 判定阈值", level=3)
document.add_paragraph("判定阈值由平台团队统一下发，接入方不得擅自调整。")
document.add_heading("第2章 检查项目", level=1)
table = document.add_table(rows=3, cols=3)
table.style = "Table Grid"
head = ["序号", "项目", "周期"]
row0 = table.rows[0].cells
for index, text in enumerate(head):
    row0[index].text = text
for row in range(1, 3):
    cells = table.rows[row].cells
    cells[0].text = str(row)
    cells[1].text = "响应耗时" if row == 1 else "连接数"
    cells[2].text = "1周" if row == 1 else "3天"
document.add_paragraph("附录A 检查记录格式")
document.add_paragraph("A.1 记录内容：日期、实例编号、版本号、结论。")
footer = document.sections[0].footer.paragraphs[0]
footer.text = "第 "
footer.add_run()._r.append(docx.oxml.parse_xml(
    '<w:fldSimple xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" w:instr=" PAGE ">'
    '<w:r><w:t>1</w:t></w:r></w:fldSimple>'
))
footer.add_run(" 页")
document.save(target)
print(os.path.getsize(target))
