from .engine import OJAdvanced120, OJRead120, OJPlan120, OJWindow120, OJSourceSlice, OJCollect, OJRife60Export

NODE_CLASS_MAPPINGS = {cls.__name__: cls for cls in (
    OJAdvanced120, OJRead120, OJPlan120, OJWindow120, OJSourceSlice, OJCollect, OJRife60Export
)}
NODE_DISPLAY_NAME_MAPPINGS = {
    "OJAdvanced120": "OpenJutsu Advanced · Standard · 120 s",
    "OJRead120": "OpenJutsu · Decode 24 FPS",
    "OJPlan120": "OpenJutsu · Advanced Swap Plan",
    "OJWindow120": "OpenJutsu · Source window",
    "OJSourceSlice": "OpenJutsu · H3 Source Slice",
    "OJCollect": "OpenJutsu · Check H3 timeline",
    "OJRife60Export": "OpenJutsu · RIFE 60 FPS + MP4"
}
__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS"]
