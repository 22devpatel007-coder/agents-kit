<template>
  <div>
    <p v-html="bio"></p>
    <div v-for="item in items" v-if="item.active" :key="item.id">{{ item.name }}</div>
  </div>
</template>
<script setup>
defineProps({ bio: String, items: Array });
</script>
