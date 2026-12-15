"""
Which of the plugin's panels a part page gets (core.get_ui_panels) - pure, so it's tested without InvenTree.

  OMG Setup   every part but an OMG harness - and a loop / splice plug designed in OMG even once it's
              linked (it's a part harnesses fit as well as a small harness of its own)
  OMG Harness / Link to OMG
              an assembly that isn't set up as a part (a splice or resistor plug built in InvenTree has a
              Component Type and isn't a harness) - and a plug designed in OMG, whose BOM is synced from
              OMG like a harness's although its design gives it a Component Type
"""


def part_panels(assembly, is_omg_harness, component_type, designed_plug):
    """(OMG Setup shown, sync panel shown) for a part."""
    setup = not is_omg_harness or designed_plug
    sync = bool(assembly) and (not component_type or designed_plug)
    return setup, sync
